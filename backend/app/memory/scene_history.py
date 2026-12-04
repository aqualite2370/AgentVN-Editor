"""Transactional, project-owned snapshots of the rows changed by a scene generation."""

import hashlib
import json

from app.memory.manager import MemoryManager
from app.models.memory import MemoryUpdate


class SceneMemoryConflict(Exception):
    """The generation or one of its rows has changed since it was recorded."""


_EMPTY_COUNTS = {"invalidated_relations": 0, "new_relations": 0, "emotion_snapshots": 0}
_TABLES = {"relational_graph", "episodic_memory"}


class SceneMemoryHistory:
    def __init__(self, manager: MemoryManager) -> None:
        self.manager = manager
        self.conn = manager.conn

    def apply(self, project_id: str, operation_id: str, updates: list[tuple[int, MemoryUpdate]],
              embed_text) -> dict[str, int]:
        payload = [(chapter, update.model_dump(mode="json")) for chapter, update in updates]
        fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()

        def existing_counts():
            receipt = self._receipt(project_id, operation_id)
            if receipt is None:
                return None
            if receipt["fingerprint"] == fingerprint:
                return json.loads(receipt["counts_json"])
            if receipt["fingerprint"] is None:
                # An undo fenced off the initial write while the embeddings were in flight.
                return _EMPTY_COUNTS.copy()
            raise SceneMemoryConflict("这次生成的记忆请求与已保存的内容不一致。")

        counts = existing_counts()
        if counts is not None:
            return counts
        # The provider can block. No SQLite write lock is held until every vector is ready.
        embeddings = [[embed_text(snapshot.summary) for snapshot in update.emotion_snapshots]
                      for _, update in updates]
        with self.conn:
            self.conn.execute("BEGIN IMMEDIATE")
            counts = existing_counts()
            if counts is not None:
                return counts
            counts = _EMPTY_COUNTS.copy()
            before: dict[tuple[str, str], dict | None] = {}
            for (chapter, update), vectors in zip(updates, embeddings, strict=True):
                result = self.manager.write_update(update, chapter, vectors, project_id=project_id, before=before)
                for kind, count in result.items():
                    counts[kind] += count
            changes = [[table, row_id, previous, self._row(table, row_id)]
                       for (table, row_id), previous in before.items()]
            self._insert(project_id, operation_id, fingerprint, 0, True, counts, changes)
            return counts

    def replay(self, project_id: str, operation_id: str, *, revision: int, applied: bool) -> int:
        with self.conn:
            self.conn.execute("BEGIN IMMEDIATE")
            receipt = self._receipt(project_id, operation_id)
            if receipt is None:
                if revision != 0 or applied:
                    raise SceneMemoryConflict("找不到这次生成的记忆记录。")
                # A timed-out apply may still be preparing embeddings. Prevent its late commit.
                self._insert(project_id, operation_id, None, 1, False, _EMPTY_COUNTS, [])
                return 1

            stored_revision = receipt["revision"]
            same_direction = bool(receipt["applied"]) == applied
            replayed = same_direction and stored_revision == revision + 1
            if not replayed and (stored_revision != revision or same_direction):
                raise SceneMemoryConflict("这次生成的记忆历史已变化，请重试当前操作。")

            changes = json.loads(receipt["changes_json"])
            for table, row_id, before, after in changes:
                expected = after if bool(receipt["applied"]) else before
                if not self._matches(table, row_id, expected):
                    raise SceneMemoryConflict("相关记忆已被其他操作修改，画布和记忆保持原状。")
            if replayed:
                return stored_revision

            for table, row_id, before, after in changes:
                self._restore(table, row_id, project_id, after if applied else before)
            self.conn.execute(
                """UPDATE scene_memory_operations SET revision = ?, applied = ?
                WHERE project_id = ? AND operation_id = ?""",
                (revision + 1, int(applied), project_id, operation_id),
            )
            return revision + 1

    def _receipt(self, project_id: str, operation_id: str):
        row = self.conn.execute("SELECT * FROM scene_memory_operations WHERE operation_id = ?",
                                (operation_id,)).fetchone()
        if row is not None and row["project_id"] != project_id:
            raise SceneMemoryConflict("这次生成的记忆属于另一个工程。")
        return row

    def _insert(self, project_id, operation_id, fingerprint, revision, applied, counts, changes):
        self.conn.execute(
            """INSERT INTO scene_memory_operations
            (project_id, operation_id, fingerprint, revision, applied, counts_json, changes_json)
            VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (project_id, operation_id, fingerprint, revision, int(applied),
             json.dumps(counts), json.dumps(changes, ensure_ascii=False)),
        )

    def _row(self, table: str, row_id: str) -> dict | None:
        if table not in _TABLES:
            raise SceneMemoryConflict("记忆历史包含未知的记录类型。")
        row = self.conn.execute(f"SELECT * FROM {table} WHERE id = ?", (row_id,)).fetchone()
        return dict(row) if row is not None else None

    def _matches(self, table: str, row_id: str, expected: dict | None) -> bool:
        actual = self._row(table, row_id)
        if expected is None or actual is None:
            return expected is actual
        # Retrieval updates this derived field even when the story and memory content stay the same.
        return all(key == "last_accessed_chapter" or key in actual and actual[key] == value
                   for key, value in expected.items())

    def _restore(self, table: str, row_id: str, project_id: str, target: dict | None) -> None:
        if target is None:
            self.conn.execute(f"DELETE FROM {table} WHERE id = ? AND project_id = ?", (row_id, project_id))
            return
        # Validate identifiers against the schema; row values always remain bound parameters.
        columns = {row["name"] for row in self.conn.execute(f"PRAGMA table_info({table})")}
        if not columns.issuperset(target) or target.get("project_id") != project_id or target.get("id") != row_id:
            raise SceneMemoryConflict("记忆历史的记录与当前数据库不一致。")
        fields = ", ".join(f'"{column}"' for column in target)
        placeholders = ", ".join("?" for _ in target)
        assignments = ", ".join(f'"{column}" = excluded."{column}"' for column in target if column != "id")
        self.conn.execute(f"""
            INSERT INTO {table} ({fields}) VALUES ({placeholders})
            ON CONFLICT(id) DO UPDATE SET {assignments} WHERE {table}.project_id = excluded.project_id
        """, tuple(target.values()))
