"""Shared editor/project state persistence."""

from __future__ import annotations

import base64
import binascii
import errno
import hashlib
import json
import logging
import mimetypes
import re
import sqlite3
import shutil
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote_to_bytes
from zipfile import BadZipFile

from app.services.project_container import is_safe_project_path, load_project_container
from app.services.project_import_validation import validate_project_import

logger = logging.getLogger("agentvn.backend.project_state")

LEGACY_PROJECT_STATE_FILE = Path("data/editor_state.json")
DEFAULT_ASSET_STORAGE_DIR = Path("data/project_assets")
DEFAULT_ASSET_PUBLIC_URL_PREFIX = "http://127.0.0.1:8278/api/project/assets"
LEGACY_CATALOG_MIGRATION_MAX_CHARS = 8 * 1024 * 1024
LEGACY_CATALOG_SUMMARY_PREFIX_CHARS = 64 * 1024
STORAGE_TRANSIENT_METADATA_KEYS = frozenset({
    "bytes",
    "data_url",
    "blob_url",
    "filePath",
    "url",
    "backend_asset_path",
})

PROJECT_GRAPH_KEY = "project_graph"
PROJECT_METADATA_KEY = "project_metadata"
RECENT_PROJECTS_KEY = "recent_projects"
PROVIDER_CONNECTIONS_KEY = "provider_connections"
PROVIDER_MODELS_KEY = "provider_models"
PROVIDER_SELECTIONS_KEY = "provider_selections"
PROVIDER_SECRETS_KEY = "provider_secrets"

EDITOR_SHARED_STATE_KEYS = {
    PROJECT_GRAPH_KEY,
    PROJECT_METADATA_KEY,
    RECENT_PROJECTS_KEY,
    PROVIDER_CONNECTIONS_KEY,
    PROVIDER_MODELS_KEY,
    PROVIDER_SELECTIONS_KEY,
    PROVIDER_SECRETS_KEY,
}


class ProjectImportError(ValueError):
    """Raised when a .vnproj file cannot be safely imported."""


def _json_clone(value: Any) -> Any:
    return json.loads(json.dumps(value, ensure_ascii=False))


def _safe_path_segment(value: Any, fallback: str) -> str:
    normalized = re.sub(r"[^A-Za-z0-9._-]+", "_", str(value or "").strip())
    normalized = normalized.strip("._-")
    return normalized[:80] or fallback


def _decode_data_url(value: str) -> tuple[str, bytes] | None:
    if not value.startswith("data:"):
        return None
    header, separator, payload = value[5:].partition(",")
    if not separator or any(ord(char) < 32 or ord(char) == 127 for char in header):
        return None
    parts = header.split(";")
    token = r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+"
    mime_type = parts[0] or "application/octet-stream"
    if parts[0] and not re.fullmatch(rf"{token}/{token}", parts[0]):
        return None
    encoded = False
    for index, parameter in enumerate(parts[1:], 1):
        if parameter.lower() == "base64":
            if encoded or index != len(parts) - 1:
                return None
            encoded = True
        else:
            name, equals, parameter_value = parameter.partition("=")
            if not equals or not re.fullmatch(token, name) or not parameter_value:
                return None
    try:
        # Decode URL escaping once, preserving literal '+' and UTF-8 bytes.
        # MIME parameters describe the bytes; they must not transcode them.
        if re.search(r"%(?![0-9a-fA-F]{2})", payload):
            return None
        raw = unquote_to_bytes(payload)
        if encoded:
            return mime_type, base64.b64decode(re.sub(rb"[\t\n\r\f ]", b"", raw), validate=True)
        return mime_type, raw
    except (binascii.Error, ValueError):
        # The caller rejects the entire operation without persisting missing
        # bytes. Never include payload contents in an error/log.
        return None


def _extension_for_mime(mime_type: str) -> str:
    known = {
        "image/jpeg": ".jpg",
        "image/png": ".png",
        "image/webp": ".webp",
        "image/gif": ".gif",
        "image/svg+xml": ".svg",
        "audio/mpeg": ".mp3",
        "audio/ogg": ".ogg",
        "audio/wav": ".wav",
        "font/ttf": ".ttf",
        "font/otf": ".otf",
        "font/woff": ".woff",
        "font/woff2": ".woff2",
    }
    return known.get(mime_type.lower()) or mimetypes.guess_extension(mime_type) or ".bin"


def _default_project_graph() -> dict[str, Any]:
    return {
        "nodes": [],
        "edges": [],
        "viewport": {"x": 0, "y": 0, "zoom": 1},
        "memoryMode": "hybrid",
    }


def _default_project_summary(project_id: str) -> dict[str, Any]:
    now = "1970-01-01T00:00:00.000Z"
    return {
        "project_id": project_id,
        "title": "Untitled Visual Novel",
        "author": "",
        "created_at": now,
        "updated_at": now,
        "node_count": 0,
        "edge_count": 0,
        "size_bytes": 0,
        "size_source": "unknown",
        "schema_version": "1.0.0",
        "has_detail": False,
    }


class ProjectStateService:
    """Load and save structured editor shared state in SQLite."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        asset_root: Path | None = None,
        asset_public_url_prefix: str = DEFAULT_ASSET_PUBLIC_URL_PREFIX,
    ) -> None:
        self.conn = conn
        self.asset_root = (asset_root or DEFAULT_ASSET_STORAGE_DIR).expanduser().resolve()
        self.asset_public_url_prefix = asset_public_url_prefix.rstrip("/")
        self.written_revisions: dict[str, str] = {}

    @staticmethod
    def default_state() -> dict[str, Any]:
        return {
            PROJECT_GRAPH_KEY: _default_project_graph(),
            PROJECT_METADATA_KEY: {},
            RECENT_PROJECTS_KEY: [],
            PROVIDER_CONNECTIONS_KEY: [],
            PROVIDER_MODELS_KEY: [],
            PROVIDER_SELECTIONS_KEY: {},
            PROVIDER_SECRETS_KEY: {},
        }

    def load_state(self, include_project: bool = True, include_recent_projects: bool = True) -> dict[str, Any]:
        keys = {
            PROVIDER_CONNECTIONS_KEY,
            PROVIDER_MODELS_KEY,
            PROVIDER_SELECTIONS_KEY,
            PROVIDER_SECRETS_KEY,
        }
        if include_project:
            keys.update({PROJECT_GRAPH_KEY, PROJECT_METADATA_KEY})
        if include_recent_projects:
            keys.add(RECENT_PROJECTS_KEY)
        placeholders = ",".join("?" for _ in keys)
        rows = self.conn.execute(
            f"SELECT key, value FROM editor_shared_state WHERE key IN ({placeholders})",
            tuple(keys),
        ).fetchall()
        raw_state = {row["key"]: self._decode_value(row["value"]) for row in rows}

        if include_project and PROJECT_GRAPH_KEY not in raw_state:
            legacy_graph = self._load_legacy_project_graph()
            if legacy_graph is not None:
                raw_state[PROJECT_GRAPH_KEY] = legacy_graph
                self._write_value(PROJECT_GRAPH_KEY, legacy_graph)

        state = {
            PROJECT_GRAPH_KEY: self._normalize_project_graph(raw_state.get(PROJECT_GRAPH_KEY)),
            PROJECT_METADATA_KEY: self._normalize_object(raw_state.get(PROJECT_METADATA_KEY)),
            RECENT_PROJECTS_KEY: self._normalize_list(raw_state.get(RECENT_PROJECTS_KEY)),
            PROVIDER_CONNECTIONS_KEY: self._normalize_list(raw_state.get(PROVIDER_CONNECTIONS_KEY)),
            PROVIDER_MODELS_KEY: self._normalize_list(raw_state.get(PROVIDER_MODELS_KEY)),
            PROVIDER_SELECTIONS_KEY: self._normalize_object(raw_state.get(PROVIDER_SELECTIONS_KEY)),
            PROVIDER_SECRETS_KEY: self._normalize_object(raw_state.get(PROVIDER_SECRETS_KEY)),
        }
        for key in (PROJECT_GRAPH_KEY, PROJECT_METADATA_KEY, RECENT_PROJECTS_KEY):
            self._refresh_backend_asset_urls(state[key])
        return state

    def save_state(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.conn.execute("BEGIN IMMEDIATE")
        with self.conn:
            return self._save_state(payload)

    def _save_state(self, payload: dict[str, Any]) -> dict[str, Any]:
        revision = payload.get("project_revision")
        project_id = self._project_id_from_payload(payload)
        if (PROJECT_METADATA_KEY in payload or PROJECT_GRAPH_KEY in payload
                or self._looks_like_legacy_graph_payload(payload)):
            if not isinstance(payload.get(PROJECT_METADATA_KEY), dict) or not isinstance(payload[PROJECT_METADATA_KEY].get("projectId"), str):
                shared = self._read_shared_value(PROJECT_METADATA_KEY)
                project_id = shared.get("projectId", project_id) if isinstance(shared, dict) else project_id
                # A graph-only legacy writer cannot identify its project.
                self._assert_project_revision(project_id, None)
            else:
                self._assert_project_revision(project_id, revision)
        normalized = self._normalize_payload(payload)
        recent_projects = normalized.get(RECENT_PROJECTS_KEY)
        if isinstance(recent_projects, list):
            self.save_projects(recent_projects, commit=False)
        current_project = self._project_from_normalized_payload(normalized)
        if current_project is None and PROJECT_GRAPH_KEY not in normalized:
            current_project = self._project_with_updated_metadata(normalized.get(PROJECT_METADATA_KEY))
        if current_project is not None:
            self.save_project(current_project, expected_revision=revision, commit=False)
        for key, value in normalized.items():
            self._write_value(key, value)
        include_project = PROJECT_GRAPH_KEY in normalized or PROJECT_METADATA_KEY in normalized
        include_recent_projects = RECENT_PROJECTS_KEY in normalized
        state = self.load_state(include_project=include_project, include_recent_projects=include_recent_projects)
        for key, value in normalized.items():
            state[key] = value
        return state

    @staticmethod
    def public_state(state: dict[str, Any]) -> dict[str, Any]:
        """Keep the legacy shape without exposing credentials in project reads."""
        return {**state, PROVIDER_SECRETS_KEY: {}}

    def load_provider_secrets(self) -> dict[str, str]:
        """Only the explicit, non-cacheable credential channel may return keys."""
        value = self._normalize_object(self._read_shared_value(PROVIDER_SECRETS_KEY))
        return {key: secret for key, secret in value.items() if isinstance(secret, str)}

    def load_catalog(self) -> list[dict[str, Any]]:
        self._ensure_catalog_from_legacy()
        self._refresh_storage_summaries()
        rows = self.conn.execute(
            """
            SELECT project_id, title, author, created_at, updated_at, node_count, edge_count,
                   size_bytes,
                   schema_version, has_detail, summary_json
            FROM editor_project_summaries
            ORDER BY display_order ASC, updated_at DESC, project_id ASC
            """
        ).fetchall()
        return [self._summary_from_row(row) for row in rows]

    def load_project(self, project_id: str) -> dict[str, Any] | None:
        row = self.conn.execute(
            "SELECT project_json FROM editor_project_details WHERE project_id = ?",
            (project_id,),
        ).fetchone()
        if row is not None:
            project = self._decode_value(row["project_json"])
            self._refresh_backend_asset_urls(project)
            return project if isinstance(project, dict) else None

        legacy_project = self._load_legacy_project(project_id)
        if legacy_project is not None:
            return self.save_project(legacy_project)
        return None

    def story_project_revision(self, project_id: str) -> str | None:
        row = self.conn.execute(
            """SELECT detail.project_json, revisions.revision FROM editor_project_details detail
            LEFT JOIN editor_project_revisions revisions USING (project_id) WHERE project_id = ?""", (project_id,),
        ).fetchone()
        return (row["revision"] or hashlib.sha256(row["project_json"].encode()).hexdigest()) if row else None

    def _advance_project_revision(self, project_id: str) -> str:
        from secrets import token_hex
        revision = token_hex(32)
        self.conn.execute("INSERT OR REPLACE INTO editor_project_revisions VALUES (?, ?)", (project_id, revision))
        self.written_revisions[project_id] = revision
        return revision

    def _assert_project_revision(self, project_id: str, expected: str | None) -> None:
        protected = self.conn.execute(
            "SELECT 1 FROM editor_story_applications WHERE project_id = ? LIMIT 1", (project_id,),
        ).fetchone()
        if (expected is not None or protected) and (not expected or expected != self.story_project_revision(project_id)):
            raise ProjectImportError("PROJECT_REVISION_CONFLICT: 工程已被其他保存修改，请重新载入。")

    def story_application(self, project_id: str, application_id: str) -> dict[str, str] | None:
        row = self.conn.execute(
            "SELECT fingerprint, revision FROM editor_story_applications WHERE project_id = ? AND application_id = ?",
            (project_id, application_id),
        ).fetchone()
        return dict(row) if row else None

    def apply_story_proposal(
        self, project_id: str, application_id: str, expected_revision: str, candidate: dict[str, Any],
    ) -> dict[str, str]:
        if candidate.get("project_id") != project_id:
            raise ProjectImportError("剧情控件提案工程归属无效。")
        try:
            fingerprint = hashlib.sha256(json.dumps(
                candidate, sort_keys=True, ensure_ascii=False, allow_nan=False,
            ).encode()).hexdigest()
        except (TypeError, ValueError) as exc:
            raise ProjectImportError("剧情控件提案数据无效。") from exc
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            existing = self.story_application(project_id, application_id)
            if existing:
                if existing["fingerprint"] != fingerprint:
                    raise ProjectImportError("该应用编号已用于另一份提案。")
                self.conn.commit()
                return existing
            if self.story_project_revision(project_id) != expected_revision:
                raise ProjectImportError("工程已被修改，请重新载入并复检提案。")
            current = self.load_project(project_id)
            if not current or candidate.get("asset_manifest") != current.get("asset_manifest"):
                raise ProjectImportError("素材清单已变化，请先保存工程并复检。")
            updated = self._normalize_project_file(candidate)
            try:
                validate_project_import(updated)
            except ValueError as exc:
                raise ProjectImportError(str(exc)) from exc
            self._upsert_project_summary(updated, has_detail=True)
            encoded = json.dumps(updated, ensure_ascii=False, allow_nan=False)
            self.conn.execute(
                "UPDATE editor_project_details SET project_json = ?, updated_at = CURRENT_TIMESTAMP WHERE project_id = ?",
                (encoded, project_id),
            )
            shared = self._read_shared_value(PROJECT_METADATA_KEY)
            if isinstance(shared, dict) and shared.get("projectId") == project_id:
                self._write_value(PROJECT_GRAPH_KEY, {
                    "nodes": updated["nodes"], "edges": updated["edges"],
                    "viewport": updated["viewport"], "memoryMode": updated["memory_mode"],
                })
                self._write_value(PROJECT_METADATA_KEY, {
                    **shared, "title": updated["title"], "author": updated["author"],
                    "updatedAt": updated["updated_at"], "assetManifest": updated["asset_manifest"],
                    "settings": updated["editor_settings"],
                })
            receipt = {"fingerprint": fingerprint, "revision": self._advance_project_revision(project_id)}
            self.conn.execute(
                "INSERT INTO editor_story_applications (project_id, application_id, fingerprint, revision) VALUES (?, ?, ?, ?)",
                (project_id, application_id, receipt["fingerprint"], receipt["revision"]),
            )
            self.conn.commit()
            return receipt
        except BaseException:
            self.conn.rollback()
            raise

    def save_project(
        self,
        project: dict[str, Any],
        *,
        size_bytes_override: int | None = None,
        size_source: str | None = None,
        expected_revision: str | None = None,
        commit: bool = True,
    ) -> dict[str, Any]:
        if commit:
            self.conn.execute("BEGIN IMMEDIATE")
            with self.conn:
                return self.save_project(project, size_bytes_override=size_bytes_override, size_source=size_source,
                                         expected_revision=expected_revision, commit=False)
        normalized = self._normalize_project_file(project)
        project_id = normalized["project_id"]
        self._assert_project_revision(project_id, expected_revision)
        externalized = self._externalize_embedded_asset_payloads(normalized, project_id)
        return self._persist_externalized_project(
            externalized,
            size_bytes_override=size_bytes_override,
            size_source=size_source,
        )

    def import_project_file(self, project_path: Path, *, source_size_bytes: int | None = None,
                            expected_revisions: dict[str, str] | None = None) -> dict[str, Any]:
        """Import a .vnproj from disk while externalizing payloads before persistence.

        The caller owns the temporary source file. The imported object is mutated
        in place during externalization so the large base64 strings are not
        duplicated by an intermediate JSON clone.
        """

        staging_dir: Path | None = None
        archive = None
        created_files: list[Path] = []
        persisted = False
        try:
            container_kind, project, archive = load_project_container(project_path)
            validate_project_import(project)
            self.conn.execute("BEGIN IMMEDIATE")
            self._assert_project_revision(project["project_id"], (expected_revisions or {}).get(project["project_id"]))
            if container_kind == "zip":
                staging_dir = Path(tempfile.mkdtemp(prefix="agentvn-vnproj-"))
                assert archive is not None
                seen_paths: set[str] = set()
                for asset in project["asset_manifest"]:
                    metadata = asset["metadata"]
                    internal_path = metadata.get("project_path")
                    if not is_safe_project_path(internal_path) or not internal_path.startswith("assets/"):
                        raise ProjectImportError(f"PROJECT_ZIP_PATH_UNSAFE: {internal_path}")
                    if internal_path in seen_paths:
                        raise ProjectImportError(f"PROJECT_ZIP_PATH_UNSAFE: duplicate entry {internal_path}")
                    seen_paths.add(internal_path)
                    try:
                        info = archive.getinfo(internal_path)
                    except KeyError as exc:
                        raise ProjectImportError(f"PROJECT_ASSET_MISSING: {internal_path}") from exc
                    target = (staging_dir / internal_path).resolve()
                    target.relative_to(staging_dir.resolve())
                    target.parent.mkdir(parents=True, exist_ok=True)
                    digest = hashlib.sha256()
                    copied = 0
                    with archive.open(info) as source, target.open("wb") as destination:
                        while chunk := source.read(1024 * 1024):
                            destination.write(chunk)
                            digest.update(chunk)
                            copied += len(chunk)
                    expected_size = metadata.get("size_bytes")
                    expected_hash = metadata.get("hash_sha256") or metadata.get("sha256")
                    has_expected_hash = isinstance(expected_hash, str) and bool(expected_hash)
                    if (
                        has_expected_hash
                        and isinstance(expected_size, int)
                        and expected_size >= 0
                        and copied != expected_size
                    ):
                        raise ProjectImportError(f"PROJECT_ASSET_HASH_MISMATCH: {internal_path} size")
                    if has_expected_hash and digest.hexdigest().lower() != expected_hash.lower():
                        raise ProjectImportError(f"PROJECT_ASSET_HASH_MISMATCH: {internal_path}")
                    metadata["size_bytes"] = copied
                    metadata["hash_sha256"] = digest.hexdigest()
                    metadata["filePath"] = str(target)
                    metadata.pop("data_url", None)
                    metadata.pop("blob_url", None)
                    metadata.pop("url", None)
                    metadata.pop("backend_asset_path", None)
            if archive is not None:
                archive.close()
                archive = None
            source_root = project_path.parent.resolve()
            allowed_roots = (source_root, staging_dir.resolve()) if staging_dir is not None else (source_root,)
            self._externalize_embedded_asset_payloads_in_place(
                project,
                project["project_id"],
                created_files,
                allowed_file_roots=allowed_roots,
                file_reference_base=source_root,
            )
            normalized = self._normalize_project_file(project)
            persisted_project = self._persist_externalized_project(
                normalized,
                size_bytes_override=source_size_bytes if source_size_bytes is not None else project_path.stat().st_size,
                size_source="container",
            )
            self.conn.commit()
            persisted = True
            return persisted_project
        except ProjectImportError:
            raise
        except (OSError, BadZipFile, KeyError) as exc:
            if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
                raise ProjectImportError("PROJECT_DISK_FULL: 磁盘空间不足，工程未写入。") from exc
            raise ProjectImportError("PROJECT_IMPORT_IO: 无法读取工程或写入素材，工程未写入。") from exc
        except ValueError as exc:
            raise ProjectImportError(str(exc)) from exc
        except Exception as exc:
            raise ProjectImportError("The project could not be imported safely.") from exc
        finally:
            try:
                if not persisted:
                    self.conn.rollback()
            finally:
                if not persisted:
                    self._cleanup_new_payload_files(created_files)
                if archive is not None:
                    archive.close()
                if staging_dir is not None:
                    shutil.rmtree(staging_dir, ignore_errors=True)

    def _persist_externalized_project(
        self,
        externalized: dict[str, Any],
        *,
        size_bytes_override: int | None = None,
        size_source: str | None = None,
    ) -> dict[str, Any]:
        project_id = externalized["project_id"]
        try:
            project_json = json.dumps(externalized, ensure_ascii=False, allow_nan=False)
        except ValueError as exc:
            # An unrenderable response must not be discovered after SQLite commits.
            raise ProjectImportError("PROJECT_IMPORT_INVALID/invalid_project_json: 工程含有非法数值，未写入。") from exc
        self._upsert_project_summary(
            externalized,
            has_detail=True,
            size_bytes_override=size_bytes_override,
            size_source=size_source,
        )
        self.conn.execute(
            """
            INSERT INTO editor_project_details (project_id, project_json, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(project_id) DO UPDATE SET
                project_json = excluded.project_json,
                updated_at = CURRENT_TIMESTAMP
            """,
            (project_id, project_json),
        )
        self._advance_project_revision(project_id)
        return externalized

    def save_projects(self, projects: list[Any], *, commit: bool = True) -> list[dict[str, Any]]:
        if commit:
            self.conn.execute("BEGIN IMMEDIATE")
            with self.conn:
                return self.save_projects(projects, commit=False)
        saved: list[dict[str, Any]] = []
        for index, project in enumerate(projects):
            if not isinstance(project, dict):
                continue
            normalized = self._normalize_project_file(project)
            self._assert_project_revision(normalized["project_id"], None)
            externalized = self._externalize_embedded_asset_payloads(normalized, normalized["project_id"])
            self._upsert_project_summary(externalized, has_detail=True, display_order=index)
            self.conn.execute(
                """
                INSERT INTO editor_project_details (project_id, project_json, updated_at)
                VALUES (?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(project_id) DO UPDATE SET
                    project_json = excluded.project_json,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (externalized["project_id"], json.dumps(externalized, ensure_ascii=False)),
            )
            saved.append(externalized)
            self._advance_project_revision(normalized["project_id"])
        return saved

    def delete_project(self, project_id: str) -> bool:
        try:
            summary_cursor = self.conn.execute(
                "DELETE FROM editor_project_summaries WHERE project_id = ?",
                (project_id,),
            )
            detail_cursor = self.conn.execute(
                "DELETE FROM editor_project_details WHERE project_id = ?",
                (project_id,),
            )
            self.conn.execute("DELETE FROM editor_story_applications WHERE project_id = ?", (project_id,))
            self.conn.execute("DELETE FROM editor_project_revisions WHERE project_id = ?", (project_id,))

            recent_projects = self._read_shared_value(RECENT_PROJECTS_KEY)
            removed_recent_reference = False
            if isinstance(recent_projects, list):
                remaining_recent_projects = [
                    project
                    for project in recent_projects
                    if not (isinstance(project, dict) and project.get("project_id") == project_id)
                ]
                removed_recent_reference = len(remaining_recent_projects) != len(recent_projects)
                if removed_recent_reference:
                    self._write_value(RECENT_PROJECTS_KEY, remaining_recent_projects)

            metadata = self._read_shared_value(PROJECT_METADATA_KEY)
            current_project_id = None
            if isinstance(metadata, dict):
                current_project_id = metadata.get("projectId") or metadata.get("project_id")
            removed_current_reference = current_project_id == project_id
            if removed_current_reference:
                self._write_value(PROJECT_GRAPH_KEY, _default_project_graph())
                self._write_value(PROJECT_METADATA_KEY, {})

            self.conn.commit()
            return (
                summary_cursor.rowcount > 0
                or detail_cursor.rowcount > 0
                or removed_recent_reference
                or removed_current_reference
            )
        except Exception:
            self.conn.rollback()
            raise

    def resolve_asset_file(self, asset_path: str) -> Path | None:
        normalized = asset_path.replace("\\", "/")
        if not normalized or normalized.startswith("/") or "\0" in normalized:
            return None
        parts = [part for part in normalized.split("/") if part]
        if any(part == ".." for part in parts):
            return None
        candidate = (self.asset_root.joinpath(*parts)).resolve()
        try:
            candidate.relative_to(self.asset_root)
        except ValueError:
            # error-log-ignore: 拒绝越过素材根目录的输入路径属于正常安全校验。
            return None
        if candidate.is_file():
            return candidate

        indexed = self._resolve_asset_file_from_project_details(normalized)
        if indexed is not None:
            return indexed

        for root in self._legacy_asset_roots():
            legacy_candidate = (root.joinpath(*parts)).resolve()
            try:
                legacy_candidate.relative_to(root)
            except ValueError:
                # error-log-ignore: 旧素材候选不在当前兼容目录中时继续检查下一个目录。
                continue
            if legacy_candidate.is_file():
                return legacy_candidate
        return None

    def _resolve_asset_file_from_project_details(self, asset_path: str) -> Path | None:
        rows = self.conn.execute("SELECT project_json FROM editor_project_details").fetchall()
        for row in rows:
            project = self._decode_value(row["project_json"])
            if not isinstance(project, dict):
                continue
            found = self._find_asset_file_path(project.get("asset_manifest"), asset_path)
            if found is not None:
                return found
        return None

    def _find_asset_file_path(self, value: Any, asset_path: str) -> Path | None:
        if isinstance(value, list):
            for item in value:
                found = self._find_asset_file_path(item, asset_path)
                if found is not None:
                    return found
            return None
        if not isinstance(value, dict):
            return None
        metadata = value.get("metadata") if isinstance(value.get("metadata"), dict) else value
        backend_asset_path = metadata.get("backend_asset_path")
        if backend_asset_path != asset_path:
            return None
        file_path = metadata.get("filePath")
        if not isinstance(file_path, str) or not file_path.strip():
            return None
        candidate = Path(file_path).expanduser().resolve()
        return candidate if candidate.is_file() else None

    def _legacy_asset_roots(self) -> list[Path]:
        candidates = [
            Path("data/project_assets"),
            Path.cwd() / "data" / "project_assets",
            Path.cwd() / "backend" / "data" / "project_assets",
        ]
        unique: list[Path] = []
        seen: set[str] = set()
        for candidate in candidates:
            resolved = candidate.expanduser().resolve()
            key = str(resolved).lower()
            if key not in seen:
                seen.add(key)
                unique.append(resolved)
        return unique

    def _project_with_updated_metadata(self, metadata: Any) -> dict[str, Any] | None:
        """Metadata autosave updates the same persisted project, never a shared graph.

        AI layout merges do not dirty the graph, so their normal save contains
        only metadata. Home/restart loads project details, which must receive
        this update too. A missing detail cannot be synthesized from another
        project's currently shared graph.
        """
        if not isinstance(metadata, dict) or not isinstance(metadata.get("projectId"), str):
            return None
        row = self.conn.execute(
            "SELECT project_json FROM editor_project_details WHERE project_id = ?",
            (metadata["projectId"],),
        ).fetchone()
        project = self._decode_value(row["project_json"]) if row else None
        if not isinstance(project, dict):
            return None
        mapping = {
            "title": "title", "author": "author", "createdAt": "created_at",
            "updatedAt": "updated_at", "schemaVersion": "schema_version",
            "assetManifest": "asset_manifest", "settings": "editor_settings",
        }
        return {**project, **{target: metadata[source] for source, target in mapping.items() if source in metadata}}

    def _project_from_normalized_payload(self, payload: dict[str, Any]) -> dict[str, Any] | None:
        graph = payload.get(PROJECT_GRAPH_KEY)
        metadata = payload.get(PROJECT_METADATA_KEY)
        if not isinstance(graph, dict) or not isinstance(metadata, dict):
            return None
        if not isinstance(graph.get("nodes"), list):
            return None
        project_id = metadata.get("projectId")
        if not isinstance(project_id, str) or not project_id.strip():
            return None
        return {
            "schema_version": metadata.get("schemaVersion") if isinstance(metadata.get("schemaVersion"), str) else "1.0.0",
            "project_id": project_id,
            "title": metadata.get("title") if isinstance(metadata.get("title"), str) else "Untitled Visual Novel",
            "author": metadata.get("author") if isinstance(metadata.get("author"), str) else "",
            "nodes": self._normalize_list(graph.get("nodes")),
            "edges": self._normalize_list(graph.get("edges")),
            "viewport": self._normalize_object(graph.get("viewport")) or {"x": 0, "y": 0, "zoom": 1},
            "memory_mode": graph.get("memoryMode") if isinstance(graph.get("memoryMode"), str) else "hybrid",
            "asset_manifest": self._normalize_list(metadata.get("assetManifest")),
            "editor_settings": self._normalize_object(metadata.get("settings")),
            "created_at": metadata.get("createdAt") if isinstance(metadata.get("createdAt"), str) else None,
            "updated_at": metadata.get("updatedAt") if isinstance(metadata.get("updatedAt"), str) else None,
        }

    def _normalize_project_file(self, project: dict[str, Any]) -> dict[str, Any]:
        project_id = project.get("project_id")
        if not isinstance(project_id, str) or not project_id.strip():
            project_id = "project_local"
        summary = _default_project_summary(project_id)
        created_at = project.get("created_at") if isinstance(project.get("created_at"), str) else summary["created_at"]
        updated_at = project.get("updated_at") if isinstance(project.get("updated_at"), str) else created_at
        return {
            "schema_version": project.get("schema_version") if isinstance(project.get("schema_version"), str) else summary["schema_version"],
            "project_id": project_id,
            "title": project.get("title") if isinstance(project.get("title"), str) else summary["title"],
            "author": project.get("author") if isinstance(project.get("author"), str) else "",
            "nodes": self._normalize_list(project.get("nodes")),
            "edges": self._normalize_list(project.get("edges")),
            "viewport": self._normalize_object(project.get("viewport")) or {"x": 0, "y": 0, "zoom": 1},
            "memory_mode": project.get("memory_mode") if isinstance(project.get("memory_mode"), str) else "hybrid",
            "asset_manifest": self._normalize_list(project.get("asset_manifest")),
            "editor_settings": self._normalize_object(project.get("editor_settings")),
            "created_at": created_at,
            "updated_at": updated_at,
        }

    def _project_summary_from_project(
        self,
        project: dict[str, Any],
        has_detail: bool,
        *,
        size_bytes_override: int | None = None,
        size_source: str | None = None,
    ) -> dict[str, Any]:
        normalized = self._normalize_project_file(project)
        serialized_size = self._normalized_project_data_size_bytes(normalized)
        storage_size = serialized_size + self._project_asset_size_bytes(normalized["project_id"], normalized) if has_detail else 0
        summary = {
            "project_id": normalized["project_id"],
            "title": normalized["title"],
            "author": normalized["author"],
            "created_at": normalized["created_at"],
            "updated_at": normalized["updated_at"],
            "node_count": len(normalized["nodes"]),
            "edge_count": len(normalized["edges"]),
            "size_bytes": storage_size,
            "schema_version": normalized["schema_version"],
            "has_detail": has_detail,
            "size_source": "storage" if has_detail else "unknown",
        }
        # Store only the relative image key in the catalog. Opening the shelf
        # should never deserialize every scene or send a full asset manifest.
        appearance = normalized["editor_settings"].get("packageAppearance")
        if has_detail and isinstance(appearance, dict):
            owner = _safe_path_segment(normalized["project_id"], "project")
            for key in ("coverAssetId", "titleBackgroundAssetId"):
                target = appearance.get(key)
                if not isinstance(target, str) or not target:
                    continue
                asset = next((a for a in normalized["asset_manifest"]
                              if isinstance(a, dict) and a.get("asset_id") == target), None)
                metadata = asset.get("metadata") if asset else None
                if not isinstance(metadata, dict) or metadata.get("placeholder"):
                    continue
                image = metadata.get("backend_asset_path")
                if (isinstance(image, str) and image.startswith(owner + "/")
                        and re.fullmatch(r"[\w.-]+/[\w-]+/[\w.-]+\.(?:png|jpe?g|webp|avif)", image, re.I | re.ASCII)):
                    summary["cover_asset_path"] = image
                    break
        if size_bytes_override is not None:
            summary["container_size_bytes"] = int(size_bytes_override)
        if size_source:
            summary["container_size_source"] = size_source
        return summary

    def _upsert_project_summary(
        self,
        project: dict[str, Any],
        *,
        has_detail: bool,
        display_order: int | None = None,
        size_bytes_override: int | None = None,
        size_source: str | None = None,
    ) -> None:
        summary = self._project_summary_from_project(
            project,
            has_detail,
            size_bytes_override=size_bytes_override,
            size_source=size_source,
        )
        self._upsert_project_summary_data(summary, has_detail=has_detail, display_order=display_order)

    def _upsert_project_summary_data(
        self,
        summary: dict[str, Any],
        *,
        has_detail: bool,
        display_order: int | None = None,
    ) -> None:
        existing = self.conn.execute(
            "SELECT display_order FROM editor_project_summaries WHERE project_id = ?",
            (summary["project_id"],),
        ).fetchone()
        next_display_order = display_order if display_order is not None else (existing["display_order"] if existing else 0)
        self.conn.execute(
            """
            INSERT INTO editor_project_summaries (
                project_id, title, author, created_at, updated_at, node_count, edge_count,
                size_bytes, schema_version, has_detail, display_order, summary_json
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(project_id) DO UPDATE SET
                title = excluded.title,
                author = excluded.author,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                node_count = excluded.node_count,
                edge_count = excluded.edge_count,
                size_bytes = excluded.size_bytes,
                schema_version = excluded.schema_version,
                has_detail = excluded.has_detail,
                display_order = excluded.display_order,
                summary_json = excluded.summary_json
            """,
            (
                summary["project_id"],
                summary["title"],
                summary["author"],
                summary["created_at"],
                summary["updated_at"],
                summary["node_count"],
                summary["edge_count"],
                summary.get("size_bytes", 0),
                summary["schema_version"],
                1 if has_detail else 0,
                next_display_order,
                json.dumps(summary, ensure_ascii=False),
            ),
        )

    def _summary_from_row(self, row: sqlite3.Row) -> dict[str, Any]:
        summary = self._decode_value(row["summary_json"])
        if not isinstance(summary, dict):
            summary = _default_project_summary(row["project_id"])
        summary.update(
            {
                "project_id": row["project_id"],
                "title": row["title"],
                "author": row["author"],
                "created_at": row["created_at"],
                "updated_at": row["updated_at"],
                "node_count": int(row["node_count"] or 0),
                "edge_count": int(row["edge_count"] or 0),
                "size_bytes": int(row["size_bytes"] or 0) if "size_bytes" in row.keys() else int(summary.get("size_bytes", 0) or 0),
                "schema_version": row["schema_version"],
                "has_detail": bool(row["has_detail"]),
            }
        )
        if summary.get("size_source") not in {"storage", "container", "unknown"}:
            summary["size_source"] = "unknown"
        return summary

    def _normalized_project_data_size_bytes(self, project: dict[str, Any]) -> int:
        """Return stable UTF-8 bytes for persisted project data, excluding runtime asset handles."""

        def normalize(value: Any) -> Any:
            if isinstance(value, dict):
                return {
                    key: normalize(child)
                    for key, child in sorted(value.items())
                    if key not in STORAGE_TRANSIENT_METADATA_KEYS
                }
            if isinstance(value, list):
                return [normalize(child) for child in value]
            return value

        canonical = normalize(project)
        encoded = json.dumps(canonical, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        return len(encoded.encode("utf-8"))

    def project_storage_size_bytes(self, project: dict[str, Any]) -> int:
        normalized = self._normalize_project_file(project)
        return (
            self._normalized_project_data_size_bytes(normalized)
            + self._project_asset_size_bytes(normalized["project_id"], normalized)
        )

    def _refresh_storage_summaries(self) -> None:
        rows = self.conn.execute(
            "SELECT project_id, summary_json FROM editor_project_summaries WHERE has_detail = 1"
        ).fetchall()
        changed = False
        for row in rows:
            summary = self._decode_value(row["summary_json"])
            if not isinstance(summary, dict) or summary.get("size_source") == "storage":
                continue
            project_row = self.conn.execute(
                "SELECT project_json FROM editor_project_details WHERE project_id = ?",
                (row["project_id"],),
            ).fetchone()
            project = self._decode_value(project_row["project_json"]) if project_row else None
            if not isinstance(project, dict):
                continue
            refreshed = self._project_summary_from_project(project, has_detail=True)
            self._upsert_project_summary_data(refreshed, has_detail=True)
            changed = True
        if changed:
            self.conn.commit()

    def _project_asset_size_bytes(self, project_id: str, project: dict[str, Any] | None = None) -> int:
        safe_project_id = _safe_path_segment(project_id, "project")
        roots = [self.asset_root, *self._legacy_asset_roots()]
        total = 0
        seen: set[str] = set()
        for root in roots:
            project_dir = root / safe_project_id
            if not project_dir.is_dir():
                continue
            try:
                for path in project_dir.rglob("*"):
                    if not path.is_file():
                        continue
                    key = str(path.resolve()).lower()
                    if key in seen:
                        continue
                    seen.add(key)
                    try:
                        total += path.stat().st_size
                    except OSError:
                        continue
            except OSError:
                continue
        if isinstance(project, dict):
            def visit(value: Any) -> None:
                nonlocal total
                if isinstance(value, list):
                    for item in value:
                        visit(item)
                    return
                if not isinstance(value, dict):
                    return
                metadata = value.get("metadata") if isinstance(value.get("metadata"), dict) else value
                file_path = metadata.get("filePath") if isinstance(metadata, dict) else None
                if isinstance(file_path, str) and file_path.strip():
                    candidate = Path(file_path).expanduser()
                    try:
                        resolved = candidate.resolve()
                        key = str(resolved).lower()
                        if key not in seen and resolved.is_file():
                            seen.add(key)
                            total += resolved.stat().st_size
                    except OSError:
                        pass
                for child in value.values():
                    visit(child)
            visit(project)
        return total

    def _shared_value_length(self, key: str) -> int:
        row = self.conn.execute(
            "SELECT length(value) AS value_length FROM editor_shared_state WHERE key = ?",
            (key,),
        ).fetchone()
        return int(row["value_length"] or 0) if row else 0

    def _read_shared_value_if_small(self, key: str, max_chars: int) -> Any:
        if self._shared_value_length(key) > max_chars:
            return None
        row = self.conn.execute("SELECT value FROM editor_shared_state WHERE key = ?", (key,)).fetchone()
        return self._decode_value(row["value"]) if row else None

    def _read_shared_value(self, key: str) -> Any:
        row = self.conn.execute("SELECT value FROM editor_shared_state WHERE key = ?", (key,)).fetchone()
        return self._decode_value(row["value"]) if row else None

    def _read_shared_value_prefix(self, key: str, max_chars: int = LEGACY_CATALOG_SUMMARY_PREFIX_CHARS) -> str:
        row = self.conn.execute(
            "SELECT substr(value, 1, ?) AS value_prefix FROM editor_shared_state WHERE key = ?",
            (max_chars, key),
        ).fetchone()
        return str(row["value_prefix"] or "") if row else ""

    def _ensure_catalog_from_legacy(self) -> None:
        existing = self.conn.execute("SELECT 1 FROM editor_project_summaries LIMIT 1").fetchone()
        if existing is not None:
            return
        legacy_recent = self._read_shared_value_if_small(RECENT_PROJECTS_KEY, LEGACY_CATALOG_MIGRATION_MAX_CHARS)
        if isinstance(legacy_recent, list) and legacy_recent:
            self.save_projects([project for project in legacy_recent if isinstance(project, dict)])
            return

        graph = self._read_shared_value_if_small(PROJECT_GRAPH_KEY, LEGACY_CATALOG_MIGRATION_MAX_CHARS)
        metadata = self._read_shared_value_if_small(PROJECT_METADATA_KEY, LEGACY_CATALOG_MIGRATION_MAX_CHARS)
        project = self._project_from_normalized_payload(
            {
                PROJECT_GRAPH_KEY: self._normalize_project_graph(graph),
                PROJECT_METADATA_KEY: self._normalize_object(metadata),
            }
        )
        if project is not None and project["nodes"]:
            self.save_project(project)
            return

        summary = self._legacy_summary_from_current_project_prefix()
        if summary is not None:
            self._upsert_project_summary_data(summary, has_detail=False)
            self.conn.commit()

    def _load_legacy_project(self, project_id: str) -> dict[str, Any] | None:
        legacy_recent = self._read_shared_value_if_small(RECENT_PROJECTS_KEY, LEGACY_CATALOG_MIGRATION_MAX_CHARS)
        if isinstance(legacy_recent, list):
            for project in legacy_recent:
                if isinstance(project, dict) and project.get("project_id") == project_id:
                    return self.save_project(project)

        legacy_recent = self._read_shared_value(RECENT_PROJECTS_KEY)
        if isinstance(legacy_recent, list):
            for project in legacy_recent:
                if isinstance(project, dict) and project.get("project_id") == project_id:
                    return self.save_project(project)

        graph = self._read_shared_value_if_small(PROJECT_GRAPH_KEY, LEGACY_CATALOG_MIGRATION_MAX_CHARS)
        metadata = self._read_shared_value_if_small(PROJECT_METADATA_KEY, LEGACY_CATALOG_MIGRATION_MAX_CHARS)
        candidate = self._project_from_normalized_payload(
            {
                PROJECT_GRAPH_KEY: self._normalize_project_graph(graph),
                PROJECT_METADATA_KEY: self._normalize_object(metadata),
            }
        )
        if candidate is not None and candidate.get("project_id") == project_id:
            return self.save_project(candidate)

        graph = self._read_shared_value(PROJECT_GRAPH_KEY)
        metadata = self._read_shared_value(PROJECT_METADATA_KEY)
        candidate = self._project_from_normalized_payload(
            {
                PROJECT_GRAPH_KEY: self._normalize_project_graph(graph),
                PROJECT_METADATA_KEY: self._normalize_object(metadata),
            }
        )
        if candidate is not None and candidate.get("project_id") == project_id:
            return self.save_project(candidate)
        return None

    def _legacy_summary_from_current_project_prefix(self) -> dict[str, Any] | None:
        metadata_prefix = self._read_shared_value_prefix(PROJECT_METADATA_KEY)
        recent_prefix = self._read_shared_value_prefix(RECENT_PROJECTS_KEY)
        project_id = self._extract_json_string_prefix(metadata_prefix, "projectId")
        if not project_id:
            return None

        graph = self._read_shared_value_if_small(PROJECT_GRAPH_KEY, LEGACY_CATALOG_MIGRATION_MAX_CHARS) or self._read_shared_value_if_small(PROJECT_GRAPH_KEY, 8 * 1024 * 1024)
        normalized_graph = self._normalize_project_graph(graph)
        title = self._extract_json_string_prefix(metadata_prefix, "title") or self._extract_json_string_prefix(recent_prefix, "title") or project_id
        author = self._extract_json_string_prefix(metadata_prefix, "author") or self._extract_json_string_prefix(recent_prefix, "author") or ""
        created_at = (
            self._extract_json_string_prefix(metadata_prefix, "createdAt")
            or self._extract_json_string_prefix(recent_prefix, "created_at")
            or "1970-01-01T00:00:00.000Z"
        )
        updated_at = (
            self._extract_json_string_prefix(metadata_prefix, "updatedAt")
            or self._extract_json_string_prefix(recent_prefix, "updated_at")
            or created_at
        )
        schema_version = (
            self._extract_json_string_prefix(metadata_prefix, "schemaVersion")
            or self._extract_json_string_prefix(recent_prefix, "schema_version")
            or "1.0.0"
        )
        return {
            "project_id": project_id,
            "title": title,
            "author": author,
            "created_at": created_at,
            "updated_at": updated_at,
            "node_count": len(normalized_graph["nodes"]),
            "edge_count": len(normalized_graph["edges"]),
            "schema_version": schema_version,
            "has_detail": False,
        }

    @staticmethod
    def _extract_json_string_prefix(raw: str, key: str) -> str | None:
        match = re.search(rf'"{re.escape(key)}"\s*:\s*"((?:\\.|[^"\\])*)"', raw)
        if not match:
            return None
        try:
            value = json.loads(f'"{match.group(1)}"')
        except json.JSONDecodeError:
            # error-log-ignore: 这是损坏工程的尽力恢复候选，单个字符串无法挽救时放弃该字段。
            return None
        return value if isinstance(value, str) and value.strip() else None

    def _normalize_payload(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self._looks_like_legacy_graph_payload(payload):
            payload = {PROJECT_GRAPH_KEY: payload}

        project_id = self._project_id_from_payload(payload)
        normalized: dict[str, Any] = {}
        created_files: list[Path] = []
        try:
            for key in EDITOR_SHARED_STATE_KEYS:
                if key not in payload:
                    continue
                value = payload[key]
                if key == PROJECT_GRAPH_KEY:
                    normalized[key] = self._externalize_embedded_asset_payloads(
                        self._normalize_project_graph(value), project_id, created_files,
                    )
                elif key in {RECENT_PROJECTS_KEY, PROVIDER_CONNECTIONS_KEY, PROVIDER_MODELS_KEY}:
                    normalized_list = self._normalize_list(value)
                    normalized[key] = (
                        self._externalize_recent_projects(normalized_list, created_files)
                        if key == RECENT_PROJECTS_KEY
                        else normalized_list
                    )
                else:
                    normalized_object = self._normalize_object(value)
                    normalized[key] = (
                        self._externalize_embedded_asset_payloads(normalized_object, project_id, created_files)
                        if key == PROJECT_METADATA_KEY
                        else normalized_object
                    )
        except Exception:
            self._cleanup_new_payload_files(created_files)
            raise
        return normalized

    def _externalize_recent_projects(self, projects: list[Any], created_files: list[Path] | None = None) -> list[Any]:
        externalized: list[Any] = []
        for index, project in enumerate(projects):
            if not isinstance(project, dict):
                externalized.append(project)
                continue
            project_id = project.get("project_id") if isinstance(project.get("project_id"), str) else f"recent_{index}"
            externalized.append(self._externalize_embedded_asset_payloads(project, project_id, created_files))
        return externalized

    def _refresh_backend_asset_urls(self, value: Any) -> None:
        """Rebind managed references to this request's sidecar, without rewriting stored bytes."""
        if isinstance(value, list):
            for child in value:
                self._refresh_backend_asset_urls(child)
        elif isinstance(value, dict):
            # Manifest assets use snake_case; externalized editor settings use camelCase.
            asset_path = value.get("backend_asset_path", value.get("backendAssetPath"))
            if is_safe_project_path(asset_path):
                public_path = asset_path.replace("\\", "/")
                value["url"] = f"{self.asset_public_url_prefix}/{quote(public_path, safe='/')}"
            for child in value.values():
                self._refresh_backend_asset_urls(child)

    @staticmethod
    def _cleanup_new_payload_files(created_files: list[Path]) -> None:
        for created_file in created_files:
            try:
                created_file.unlink(missing_ok=True)
            except OSError:
                logger.warning("Failed to clean up a rejected embedded project asset: %s", created_file)

    @staticmethod
    @contextmanager
    def _open_new_asset(path: Path, created_files: list[Path] | None):
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            destination = path.open("xb")
        except FileExistsError:
            if not path.is_file():
                raise
            yield None
            return
        with destination:
            # Record ownership before writing; write or close can fail after
            # some bytes have already been placed at the final path.
            if created_files is not None:
                created_files.append(path)
            yield destination

    def _externalize_embedded_asset_payloads(
        self, value: Any, project_id: str | None, created_files: list[Path] | None = None,
    ) -> Any:
        cloned = _json_clone(value)
        local_files: list[Path] = [] if created_files is None else created_files
        try:
            self._externalize_embedded_asset_payloads_in_place(cloned, project_id, local_files)
        except Exception:
            if created_files is None:
                self._cleanup_new_payload_files(local_files)
            raise
        return cloned

    def _externalize_embedded_asset_payloads_in_place(
        self,
        value: Any,
        project_id: str | None,
        created_files: list[Path] | None = None,
        allowed_file_roots: tuple[Path, ...] | None = None,
        file_reference_base: Path | None = None,
    ) -> None:
        self._refresh_backend_asset_urls(value)
        def visit(item: Any, asset_id: str | None = None, asset_type: str | None = None) -> None:
            if isinstance(item, list):
                for child in item:
                    visit(child, asset_id, asset_type)
                return
            if not isinstance(item, dict):
                return

            next_asset_id = item.get("asset_id") if isinstance(item.get("asset_id"), str) else asset_id
            next_asset_type = item.get("asset_type") if isinstance(item.get("asset_type"), str) else asset_type

            data_url = item.get("data_url")
            blob_url = item.get("blob_url")
            embedded_url = data_url if isinstance(data_url, str) and data_url.startswith("data:") else None
            if embedded_url is None and isinstance(blob_url, str) and blob_url.startswith("data:"):
                embedded_url = blob_url
            if embedded_url is not None:
                self._externalize_metadata_payload(
                    item,
                    embedded_url,
                    project_id,
                    next_asset_id,
                    next_asset_type,
                    created_files,
                )
            elif not item.get("url") and not item.get("backend_asset_path"):
                self._copy_file_asset_reference(
                    item,
                    project_id,
                    next_asset_id,
                    next_asset_type,
                    created_files,
                    allowed_file_roots,
                    file_reference_base,
                )

            inline_data_url = item.get("dataUrl")
            if isinstance(inline_data_url, str) and inline_data_url.startswith("data:"):
                self._externalize_inline_payload(
                    item,
                    inline_data_url,
                    project_id,
                    next_asset_id,
                    next_asset_type,
                    created_files,
                )

            for child in item.values():
                visit(child, next_asset_id, next_asset_type)

        visit(value)

    def _externalize_metadata_payload(
        self,
        metadata: dict[str, Any],
        data_url: str,
        project_id: str | None,
        asset_id: str | None,
        asset_type: str | None,
        created_files: list[Path] | None = None,
    ) -> None:
        decoded = _decode_data_url(data_url)
        if decoded is None:
            raise ProjectImportError("PROJECT_ASSET_DATA_URL_INVALID: 内嵌素材编码无效，工程未写入。")

        mime_type, payload = decoded
        digest = hashlib.sha256(payload).hexdigest()[:16]
        safe_project_id = _safe_path_segment(project_id, "project")
        safe_asset_type = _safe_path_segment(asset_type, "asset")
        safe_asset_id = _safe_path_segment(asset_id or metadata.get("display_name") or metadata.get("filename"), "asset")
        extension = _extension_for_mime(mime_type)
        relative_path = Path(safe_project_id) / safe_asset_type / f"{safe_asset_id}-{digest}{extension}"
        absolute_path = self.asset_root / relative_path
        with self._open_new_asset(absolute_path, created_files) as destination:
            if destination is not None:
                destination.write(payload)

        public_path = relative_path.as_posix()
        metadata["mime_type"] = metadata.get("mime_type") or mime_type
        metadata["size_bytes"] = metadata.get("size_bytes") or len(payload)
        metadata["filePath"] = str(absolute_path)
        metadata["url"] = f"{self.asset_public_url_prefix}/{quote(public_path, safe='/')}"
        metadata["backend_asset_path"] = public_path
        metadata.pop("data_url", None)
        if isinstance(metadata.get("blob_url"), str) and metadata["blob_url"].startswith("data:"):
            metadata.pop("blob_url", None)

    def _copy_file_asset_reference(
        self,
        metadata: dict[str, Any],
        project_id: str | None,
        asset_id: str | None,
        asset_type: str | None,
        created_files: list[Path] | None = None,
        allowed_file_roots: tuple[Path, ...] | None = None,
        file_reference_base: Path | None = None,
    ) -> None:
        raw_file_path = metadata.get("filePath")
        if not isinstance(raw_file_path, str) or not raw_file_path.strip():
            return
        source_path = Path(raw_file_path).expanduser()
        if not source_path.is_absolute() and file_reference_base is not None:
            source_path = file_reference_base / source_path
        source_path = source_path.resolve()
        if allowed_file_roots is not None:
            allowed = False
            for root in allowed_file_roots:
                try:
                    source_path.relative_to(root)
                    allowed = True
                    break
                except ValueError:
                    continue
            if not allowed:
                metadata.pop("filePath", None)
                return
        if not source_path.is_file():
            if allowed_file_roots is not None:
                metadata.pop("filePath", None)
                return
            backend_asset_path = metadata.get("backend_asset_path")
            resolved_asset = self.resolve_asset_file(backend_asset_path) if isinstance(backend_asset_path, str) else None
            if resolved_asset is None:
                return
            source_path = resolved_asset

        try:
            source_size = source_path.stat().st_size
            digest_builder = hashlib.sha256()
            with source_path.open("rb") as source:
                while chunk := source.read(1024 * 1024):
                    digest_builder.update(chunk)
            digest_full = digest_builder.hexdigest()
        except OSError as exc:
            if allowed_file_roots is not None:
                raise
            logger.warning(
                "工程素材读取失败，已保留原引用：project_id=%s asset_id=%s path=%s error=%s",
                project_id,
                asset_id,
                source_path,
                exc,
            )
            return

        mime_type = (
            metadata.get("mime_type")
            if isinstance(metadata.get("mime_type"), str)
            else mimetypes.guess_type(source_path.name)[0] or "application/octet-stream"
        )
        expected_size = metadata.get("size_bytes")
        if isinstance(expected_size, int) and expected_size >= 0 and source_size != expected_size:
            raise ProjectImportError(f"PROJECT_ASSET_HASH_MISMATCH: {source_path} size")
        expected_hash = metadata.get("hash_sha256") or metadata.get("sha256")
        if isinstance(expected_hash, str) and expected_hash and digest_full.lower() != expected_hash.lower():
            raise ProjectImportError(f"PROJECT_ASSET_HASH_MISMATCH: {source_path}")
        digest = digest_full[:16]
        safe_project_id = _safe_path_segment(project_id, "project")
        safe_asset_type = _safe_path_segment(asset_type, "asset")
        safe_asset_id = _safe_path_segment(asset_id or metadata.get("display_name") or source_path.stem, "asset")
        extension = source_path.suffix or _extension_for_mime(mime_type)
        relative_path = Path(safe_project_id) / safe_asset_type / f"{safe_asset_id}-{digest}{extension}"
        absolute_path = self.asset_root / relative_path
        with self._open_new_asset(absolute_path, created_files) as destination:
            if destination is not None:
                with source_path.open("rb") as source:
                    shutil.copyfileobj(source, destination, length=1024 * 1024)

        public_path = relative_path.as_posix()
        metadata["mime_type"] = metadata.get("mime_type") or mime_type
        metadata["size_bytes"] = source_size
        metadata["hash_sha256"] = digest_full
        metadata["filePath"] = str(absolute_path)
        metadata["url"] = f"{self.asset_public_url_prefix}/{quote(public_path, safe='/')}"
        metadata["backend_asset_path"] = public_path

    def _externalize_inline_payload(
        self,
        payload_owner: dict[str, Any],
        data_url: str,
        project_id: str | None,
        asset_id: str | None,
        asset_type: str | None,
        created_files: list[Path] | None = None,
    ) -> None:
        decoded = _decode_data_url(data_url)
        if decoded is None:
            raise ProjectImportError("PROJECT_ASSET_DATA_URL_INVALID: 内嵌素材编码无效，工程未写入。")

        mime_type, payload = decoded
        digest = hashlib.sha256(payload).hexdigest()[:16]
        safe_project_id = _safe_path_segment(project_id, "project")
        safe_asset_type = _safe_path_segment(asset_type or "inline", "inline")
        safe_asset_id = _safe_path_segment(asset_id or payload_owner.get("fileName") or "payload", "payload")
        extension = _extension_for_mime(mime_type)
        relative_path = Path(safe_project_id) / safe_asset_type / f"{safe_asset_id}-{digest}{extension}"
        absolute_path = self.asset_root / relative_path
        with self._open_new_asset(absolute_path, created_files) as destination:
            if destination is not None:
                destination.write(payload)

        public_path = relative_path.as_posix()
        payload_owner["mimeType"] = payload_owner.get("mimeType") or mime_type
        payload_owner["sizeBytes"] = payload_owner.get("sizeBytes") or len(payload)
        payload_owner["filePath"] = str(absolute_path)
        payload_owner["url"] = f"{self.asset_public_url_prefix}/{quote(public_path, safe='/')}"
        payload_owner["backendAssetPath"] = public_path
        payload_owner.pop("dataUrl", None)

    @staticmethod
    def _project_id_from_payload(payload: dict[str, Any]) -> str | None:
        metadata = payload.get(PROJECT_METADATA_KEY)
        if isinstance(metadata, dict) and isinstance(metadata.get("projectId"), str):
            return metadata["projectId"]
        recent_projects = payload.get(RECENT_PROJECTS_KEY)
        if isinstance(recent_projects, list) and recent_projects:
            first = recent_projects[0]
            if isinstance(first, dict) and isinstance(first.get("project_id"), str):
                return first["project_id"]
        return None

    def _write_value(self, key: str, value: Any) -> None:
        encoded = json.dumps(value, ensure_ascii=False)
        self.conn.execute(
            """
            INSERT INTO editor_shared_state (key, value, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = CURRENT_TIMESTAMP
            """,
            (key, encoded),
        )

    @staticmethod
    def _decode_value(raw: str) -> Any:
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            logger.warning("工程数据库中的 JSON 数据损坏，已忽略该字段：length=%s error=%s", len(raw), exc)
            return None

    @staticmethod
    def _normalize_object(value: Any) -> dict[str, Any]:
        return _json_clone(value) if isinstance(value, dict) else {}

    @staticmethod
    def _normalize_list(value: Any) -> list[Any]:
        return _json_clone(value) if isinstance(value, list) else []

    def _normalize_project_graph(self, value: Any) -> dict[str, Any]:
        if isinstance(value, dict):
            return {
                "nodes": self._normalize_list(value.get("nodes")),
                "edges": self._normalize_list(value.get("edges")),
                "viewport": self._normalize_object(value.get("viewport")) or {"x": 0, "y": 0, "zoom": 1},
                "memoryMode": value.get("memoryMode") if isinstance(value.get("memoryMode"), str) else "hybrid",
            }
        return _default_project_graph()

    @staticmethod
    def _looks_like_legacy_graph_payload(payload: dict[str, Any]) -> bool:
        return any(key in payload for key in ("nodes", "edges", "viewport", "memoryMode"))

    def _load_legacy_project_graph(self) -> dict[str, Any] | None:
        if not LEGACY_PROJECT_STATE_FILE.exists():
            return None
        try:
            legacy = json.loads(LEGACY_PROJECT_STATE_FILE.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning(
                "旧版工程状态读取失败，已按空状态恢复：path=%s error=%s",
                LEGACY_PROJECT_STATE_FILE,
                exc,
            )
            return None
        if not isinstance(legacy, dict):
            return None
        return self._normalize_project_graph(legacy)
