from __future__ import annotations

import sqlite3
from pathlib import Path

from app.db.init_db import init_db
from app.db.migrate import migrate_legacy_databases


def _database(path: Path, project_id: str, title: str) -> None:
    conn = sqlite3.connect(path)
    init_db(conn)
    conn.execute(
        """
        INSERT INTO editor_project_summaries
          (project_id, title, author, updated_at, summary_json, size_bytes)
        VALUES (?, ?, 'author', CURRENT_TIMESTAMP, '{}', 0)
        """,
        (project_id, title),
    )
    conn.execute(
        """
        INSERT INTO editor_project_details(project_id, project_json)
        VALUES (?, ?)
        """,
        (project_id, '{"project_id":"' + project_id + '"}'),
    )
    conn.commit()
    conn.close()


def test_legacy_database_merge_is_transactional_idempotent_and_shared_wins(tmp_path: Path) -> None:
    target = tmp_path / "shared" / "vn_engine.db"
    legacy = tmp_path / "legacy" / "vn_engine.db"
    target.parent.mkdir()
    legacy.parent.mkdir()
    _database(target, "conflict", "Shared")
    _database(legacy, "conflict", "Legacy")
    _database(legacy, "legacy-only", "Legacy only")

    result = migrate_legacy_databases(target, [legacy])

    assert result["status"] == "MERGED"
    assert result["conflicts"] == ["conflict"]
    assert result["backups"]
    conn = sqlite3.connect(target)
    rows = conn.execute("SELECT project_id, title FROM editor_project_summaries ORDER BY project_id").fetchall()
    conn.close()
    assert rows == [("conflict", "Shared"), ("legacy-only", "Legacy only")]

    second = migrate_legacy_databases(target, [legacy])
    assert second["status"] == "SKIPPED"
