import json
import sqlite3

import pytest

from app.db.init_db import init_db
from app.services.project_state_service import ProjectImportError, ProjectStateService


def service(database, assets):
    connection = sqlite3.connect(database)
    connection.row_factory = sqlite3.Row
    init_db(connection)
    return ProjectStateService(connection, asset_root=assets)


def project(project_id="stories"):
    return {
        "schema_version": "1.1.0",
        "project_id": project_id,
        "title": "Story fixture",
        "author": "QA",
        "created_at": "2026-11-25T00:00:00Z",
        "updated_at": "2026-11-25T00:00:00Z",
        "nodes": [{"id": "start", "data": {"nodeKind": "start"}},
                  {"id": "scene", "data": {"nodeKind": "scene", "scene": {"commands": []}}}],
        "edges": [{"id": "entry", "source": "start", "target": "scene"}],
        "asset_manifest": [],
        "editor_settings": {},
        "viewport": {"x": 0, "y": 0, "zoom": 1},
        "memory_mode": "hybrid",
    }


def state(snapshot, revision=None):
    return {
        "project_revision": revision,
        "project_graph": {"nodes": snapshot["nodes"], "edges": snapshot["edges"]},
        "project_metadata": {"projectId": snapshot["project_id"], "title": snapshot["title"],
                             "settings": snapshot["editor_settings"]},
    }


def test_story_application_commit_recovery_and_competing_writers(tmp_path):
    db, assets = tmp_path / "state.sqlite", tmp_path / "assets"
    author, competing = service(db, assets), service(db, assets)
    original = project()
    author.save_state(state(original))
    revision = competing.story_project_revision("stories")
    applied = {**author.load_project("stories"), "editor_settings": {"accepted": "two themes"}}
    receipt = author.apply_story_proposal("stories", "application-1", revision, applied)
    assert competing.load_project("stories") == applied
    assert competing.load_state()["project_metadata"]["settings"] == applied["editor_settings"]
    assert competing.apply_story_proposal("stories", "application-1", revision, applied) == receipt
    with pytest.raises(ProjectImportError, match="另一份提案"):
        competing.apply_story_proposal("stories", "application-1", revision, original)
    with pytest.raises(ProjectImportError, match="PROJECT_REVISION_CONFLICT"):
        competing.save_state(state(original, revision))
    with pytest.raises(ProjectImportError, match="PROJECT_REVISION_CONFLICT"):
        competing.save_state({"project_graph": {"nodes": []}})
    with pytest.raises(ProjectImportError, match="PROJECT_REVISION_CONFLICT"):
        competing.save_state({"project_metadata": state(original)["project_metadata"], "project_revision": revision})
    with pytest.raises(ProjectImportError, match="PROJECT_REVISION_CONFLICT"):
        competing.save_project(original, expected_revision=revision)
    path = tmp_path / "same.vnproj"
    path.write_text(json.dumps(original), encoding="utf-8")
    with pytest.raises(ProjectImportError, match="PROJECT_REVISION_CONFLICT"):
        competing.import_project_file(path)
    assert competing.load_project("stories") == applied
    competing.save_state({"provider_selections": {"text_generation": "controlled"}})
    assert competing.story_project_revision("stories") == receipt["revision"]
    competing.save_state(state({**applied, "title": "Further editing"}, receipt["revision"]))
    assert competing.load_project("stories")["title"] == "Further editing"
    assert competing.story_project_revision("stories") != receipt["revision"]
    competing.conn.close()
    reopened = service(db, assets)
    assert reopened.story_application("stories", "application-1") == receipt
    assert reopened.delete_project("stories")
    reopened.save_project(original)
    assert reopened.story_application("stories", "application-1") is None
    with pytest.raises(ProjectImportError, match="重新载入"):
        reopened.apply_story_proposal("stories", "application-1", revision, applied)


def test_story_application_rolls_back_summary_and_detail_without_touching_other_shared_project(tmp_path):
    db, assets = tmp_path / "state.sqlite", tmp_path / "assets"
    author, reader = service(db, assets), service(db, assets)
    author.save_project(project())
    author.save_state(state(project("other")))
    revision = author.story_project_revision("stories")
    expected = {**author.load_project("stories"), "title": "Proposed"}
    author.conn.execute("""
        CREATE TRIGGER abort_story_receipt BEFORE INSERT ON editor_story_applications
        BEGIN SELECT RAISE(ABORT, 'controlled failure'); END
    """)
    with pytest.raises(sqlite3.IntegrityError, match="controlled failure"):
        author.apply_story_proposal("stories", "application-2", revision, expected)
    assert reader.story_project_revision("stories") == revision
    assert reader.load_project("stories")["title"] == "Story fixture"
    assert reader.story_application("stories", "application-2") is None
    assert {item["title"] for item in reader.load_catalog()} == {"Story fixture"}
    author.conn.execute("DROP TRIGGER abort_story_receipt")
    author.apply_story_proposal("stories", "application-2", revision, expected)
    assert reader.load_project("stories")["title"] == "Proposed"
    assert reader.load_state()["project_metadata"]["projectId"] == "other"
