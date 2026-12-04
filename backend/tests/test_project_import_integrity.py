"""Real file import routes with a disposable catalog and content store."""

import errno
import hashlib
import json
import sqlite3
import time
from pathlib import Path
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient

from app.api.deps import get_project_state_service
from app.db.init_db import init_db
from app.main import create_app
from app.services import project_state_service as module
from app.services.project_state_service import ProjectImportError, ProjectStateService


def fixture(title="已保存的工程"):
    return {
        "schema_version": "1.0.0", "project_id": "qa-import-integrity", "title": title, "author": "QA",
        "nodes": [
            {"id": "start", "data": {"nodeKind": "start"}},
            {"id": "scene", "data": {"nodeKind": "scene", "scene": {"commands": []}}},
            {"id": "other", "data": {"nodeKind": "ending"}},
        ],
        "edges": [{"id": "entry", "source": "start", "target": "scene", "sourceHandle": "default"}],
        "viewport": {"x": 0, "y": 0, "zoom": 1}, "memory_mode": "hybrid", "editor_settings": {},
        "asset_manifest": [{"asset_id": "original", "asset_type": "ui", "metadata": {
            "data_url": "data:text/plain;base64,b3JpZ2luYWw=",
        }}],
    }


def write_bundle(path, candidate):
    with ZipFile(path, "w") as archive:
        for name, content in {"first": b"first replacement", "second": b"second replacement"}.items():
            entry = f"assets/{name}.txt"
            archive.writestr(entry, content)
            candidate["asset_manifest"].append({"asset_id": name, "asset_type": "ui", "metadata": {
                "project_path": entry, "hash_sha256": hashlib.sha256(content).hexdigest(), "size_bytes": len(content),
            }})
        archive.writestr("project.json", json.dumps(candidate))


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(module, "LEGACY_PROJECT_STATE_FILE", tmp_path / "no-legacy.json")
    connection = sqlite3.connect(tmp_path / "catalog.db", check_same_thread=False)
    connection.row_factory = sqlite3.Row
    init_db(connection)
    service = ProjectStateService(connection, asset_root=tmp_path / "project_assets")
    baseline = service.save_project(fixture())
    app = create_app()
    app.dependency_overrides[get_project_state_service] = lambda: service
    yield service, TestClient(app), baseline
    connection.close()


def ticket_for(service, source):
    token = "qa-import-ticket"
    directory = service.asset_root.parent / "project-import-tickets"
    directory.mkdir(exist_ok=True)
    ticket = directory / f"{token}.json"
    ticket.write_text(json.dumps({"path": str(source), "created_at": int(time.time()),
                                  "size_bytes": source.stat().st_size}), encoding="utf-8")
    return token, ticket


def snapshot(service, baseline):
    return (service.load_catalog(), service.load_project(baseline["project_id"]),
            {p.relative_to(service.asset_root): p.read_bytes()
             for p in service.asset_root.rglob("*") if p.is_file()})


@pytest.mark.parametrize("entry", ["ticket", "upload", "ticket-validated", "upload-validated"])
@pytest.mark.parametrize("fault,code", [
    ("no-start", "single_start_node"), ("no-entry", "start_connection"),
    ("dangling", "broken_edge"), ("invalid-choice", "broken_choice_handle"),
    ("fanout", "multiple_default_successors"), ("malformed-node", "invalid_graph_item"),
    ("blank-id", "invalid_project_shape"), ("nonfinite", "invalid_project_json"),
])
def test_rejected_file_does_not_replace_same_id_project(isolated, tmp_path, entry, fault, code):
    service, client, baseline = isolated
    before = snapshot(service, baseline)
    candidate = fixture("这份文件不能覆盖项目库")
    candidate["asset_manifest"] = []
    if fault == "no-start":
        candidate["nodes"][0]["data"]["nodeKind"] = "ending"
    elif fault == "no-entry":
        candidate["edges"] = []
    elif fault == "dangling":
        candidate["edges"][0]["target"] = "deleted"
    elif fault == "invalid-choice":
        candidate["edges"].append({"id": "choice", "source": "scene", "target": "other", "sourceHandle": "ghost"})
    elif fault == "fanout":
        candidate["edges"] += [{"id": f"scene-{target}", "source": "scene", "target": target}
                               for target in ("start", "other")]
    elif fault == "malformed-node":
        candidate["nodes"].append(None)
    elif fault == "blank-id":
        candidate["project_id"] = "   "
    else:
        candidate["viewport"]["zoom"] = float("nan")
    source = tmp_path / "不应覆盖.vnproj"
    write_bundle(source, candidate)
    original = source.read_bytes()
    if entry.startswith("ticket"):
        token, ticket = ticket_for(service, source)
        response = client.post(f"/api/project/projects/import-{entry}", json={"token": token})
        assert not ticket.exists()
    else:
        suffix = "-validated" if entry.endswith("-validated") else ""
        response = client.post(f"/api/project/projects/import{suffix}", content=original)
    assert (response.status_code, response.json().get("detail", "").split(":")[0], snapshot(service, baseline)) == (
        422, f"PROJECT_IMPORT_INVALID/{code}", before,
    )
    assert source.read_bytes() == original


def test_hosting_failure_removes_bytes_written_before_and_within_failed_asset(isolated, tmp_path, monkeypatch):
    service, _, baseline = isolated
    before = snapshot(service, baseline)
    candidate = fixture("写失败的工程")
    candidate["asset_manifest"] = []
    source = tmp_path / "将写入失败.vnproj"
    write_bundle(source, candidate)
    real_copy = module.shutil.copyfileobj

    def partial_copy(src, dst, length):
        if Path(dst.name).name.startswith("second-"):
            dst.write(b"partial")
            raise OSError(errno.ENOSPC, "simulated full drive")
        return real_copy(src, dst, length=length)

    monkeypatch.setattr(module.shutil, "copyfileobj", partial_copy)
    with pytest.raises(ProjectImportError, match="PROJECT_DISK_FULL"):
        service.import_project_file(source)
    assert snapshot(service, baseline) == before


def test_sql_failure_after_summary_upsert_restores_summary_detail_and_assets(isolated, tmp_path):
    service, _, baseline = isolated
    before = snapshot(service, baseline)
    candidate = fixture("会在写详情时失败")
    candidate["asset_manifest"] = []
    source = tmp_path / "数据库写失败.vnproj"
    write_bundle(source, candidate)
    service.conn.execute("""CREATE TRIGGER qa_reject_update BEFORE UPDATE ON editor_project_details
                            BEGIN SELECT RAISE(ABORT, 'qa simulated write failure'); END""")
    with pytest.raises(ProjectImportError, match="could not be imported safely"):
        service.import_project_file(source)
    assert not service.conn.in_transaction
    assert snapshot(service, baseline) == before


def test_ticket_success_replaces_same_id_and_reopen_reads_hosted_media(isolated, tmp_path):
    service, client, baseline = isolated
    old_media = baseline["asset_manifest"][0]["metadata"]["backend_asset_path"]
    candidate = fixture("有效新版本")
    candidate["asset_manifest"] = []
    # Duplicate identical default connections have always been accepted by the Editor.
    candidate["edges"].append({"id": "duplicate", "source": "start", "target": "scene"})
    source = tmp_path / "有效新版本.vnproj"
    write_bundle(source, candidate)
    origin = source.read_bytes()
    token, ticket = ticket_for(service, source)
    response = client.post("/api/project/projects/import-ticket", json={"token": token})
    assert response.status_code == 200, response.text
    assert not ticket.exists() and source.read_bytes() == origin
    assert client.post("/api/project/projects/import-ticket", json={"token": token}).status_code == 404
    reopened = client.get(f"/api/project/projects/{candidate['project_id']}").json()["data"]
    assert reopened == response.json()["data"]
    assert reopened["title"] == "有效新版本"
    assert service.load_catalog()[0]["title"] == reopened["title"]
    assert service.resolve_asset_file(old_media).read_bytes() == b"original"
    for asset in reopened["asset_manifest"]:
        key = asset["metadata"]["backend_asset_path"]
        hosted = client.get(f"/api/project/assets/{key}")
        assert hosted.status_code == 200
        assert hosted.content == f"{asset['asset_id']} replacement".encode()
