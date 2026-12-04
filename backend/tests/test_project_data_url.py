"""DATAURL-01: real import/persistence boundaries, not only decoder syntax."""
import base64
import copy
import hashlib
import json
import sqlite3
from pathlib import Path
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from app.api.deps import get_project_state_service
from app.db.init_db import init_db
from app.main import create_app
from app.services import project_state_service as module
from app.services.project_state_service import ProjectImportError, ProjectStateService

SVG = '<svg xmlns="http://www.w3.org/2000/svg"><text>你好,+#% &amp; portrait</text></svg>'.encode()
ENCODED = quote(SVG.decode(), safe="")
BASE64 = base64.b64encode(SVG).decode()


@pytest.fixture
def service(tmp_path, monkeypatch):
    monkeypatch.setattr(module, "LEGACY_PROJECT_STATE_FILE", tmp_path / "no-legacy.json")
    connection = sqlite3.connect(":memory:", check_same_thread=False)
    connection.row_factory = sqlite3.Row
    init_db(connection)
    yield ProjectStateService(connection, asset_root=tmp_path / "assets")
    connection.close()


def project(data_url, project_id="charset-regression"):
    return {
        "schema_version": "1.0.0", "project_id": project_id, "title": "Charset素材", "author": "QA",
        "nodes": [{"id": "start", "data": {"nodeKind": "start"}},
                  {"id": "scene", "data": {"nodeKind": "scene"}}],
        "edges": [{"id": "entry", "source": "start", "target": "scene"}],
        "viewport": {"x": 0, "y": 0, "zoom": 1}, "memory_mode": "hybrid", "editor_settings": {},
        "asset_manifest": [{"asset_id": "portrait", "asset_type": "portrait",
                            "metadata": {"data_url": data_url, "blob_url": data_url, "filename": "头像.svg"}}],
    }


@pytest.mark.parametrize("header,payload", [
    ("image/svg+xml", ENCODED),
    ("image/svg+xml;charset=utf-8", ENCODED),
    ("image/svg+xml;charset=UTF-8;name=portrait.svg", ENCODED),
    ("image/svg+xml;base64", BASE64),
    ("image/svg+xml;charset=utf-8;base64", BASE64),
    ("image/svg+xml;charset=utf-8;BASE64", BASE64),
    ("image/svg+xml;name=portrait.svg;charset=utf-8;base64", BASE64[:20] + "\n" + BASE64[20:]),
])
def test_data_url_import_preserves_exact_bytes_after_reopen(service, tmp_path, header, payload):
    original = project(f"data:{header},{payload}")
    file = tmp_path / "中文 路径.vnproj"
    file.write_text(json.dumps(original, ensure_ascii=False), encoding="utf-8")
    before = file.read_bytes()
    imported = service.import_project_file(file)
    metadata = imported["asset_manifest"][0]["metadata"]
    assert "data_url" not in metadata and "blob_url" not in metadata
    assert metadata["mime_type"] == "image/svg+xml"
    assert Path(metadata["filePath"]).read_bytes() == SVG
    reopened = service.load_project(original["project_id"])
    assert service.resolve_asset_file(reopened["asset_manifest"][0]["metadata"]["backend_asset_path"]).read_bytes() == SVG
    assert file.read_bytes() == before


@pytest.mark.parametrize("entry", ["data_url", "blob_url", "dataUrl"])
def test_data_url_all_embedded_fields_preserve_charset_bytes(service, entry):
    payload = {"project_metadata": {"projectId": "charset-fields", "settings": {"visual": {
        entry: f"data:image/svg+xml;charset=utf-8,{ENCODED}",
    }}}}
    saved = service.save_state(payload)
    visual = saved["project_metadata"]["settings"]["visual"]
    assert entry not in visual
    assert Path(visual["filePath"]).read_bytes() == SVG
    assert payload["project_metadata"]["settings"]["visual"][entry].startswith("data:")


@pytest.mark.parametrize("invalid", [
    "data:image/svg+xml;base64,!!!!",
    "data:image/svg+xml;base64,abc",
    "data:image/svg+xml;charset=utf-8,%GG",
    "data:image/svg+xml;charset=utf-8",
    "data:image/svg+xml;unsupported,abc",
    "data:image/svg+xml;base64;charset=utf-8,YQ==",
    "data:image/svg+xml;base64;base64,YQ==",
])
@pytest.mark.parametrize("operation", ["file", "detail", "state"])
def test_data_url_invalid_input_does_not_replace_project_or_leave_new_files(service, tmp_path, invalid, operation):
    baseline = service.save_project(project(f"data:image/svg+xml;base64,{BASE64}"))
    before = copy.deepcopy(baseline)
    files = {p: p.read_bytes() for p in service.asset_root.rglob("*") if p.is_file()}
    candidate = project("data:text/plain;base64,bmV3LWZpbGU=")
    candidate["asset_manifest"].append({"asset_id": "bad", "asset_type": "ui", "metadata": {"data_url": invalid}})
    untouched = copy.deepcopy(candidate)
    with pytest.raises(ProjectImportError, match="PROJECT_ASSET_DATA_URL_INVALID"):
        if operation == "file":
            file = tmp_path / "invalid.vnproj"
            file.write_text(json.dumps(candidate), encoding="utf-8")
            service.import_project_file(file)
        elif operation == "detail":
            service.save_project(candidate)
        else:
            service.save_state({"project_metadata": {"projectId": candidate["project_id"],
                                                     "assetManifest": candidate["asset_manifest"]}})
    assert candidate == untouched
    assert service.load_project(before["project_id"]) == before
    assert {p: p.read_bytes() for p in service.asset_root.rglob("*") if p.is_file()} == files


def test_data_url_invalid_inline_setting_rolls_back_other_new_asset(service, tmp_path):
    candidate = project("data:text/plain;base64,bmV3LWZpbGU=")
    candidate["editor_settings"] = {"image": {"dataUrl": "data:image/png;base64,!!!!"}}
    file = tmp_path / "invalid-inline.vnproj"
    file.write_text(json.dumps(candidate), encoding="utf-8")
    with pytest.raises(ProjectImportError, match="PROJECT_ASSET_DATA_URL_INVALID"):
        service.import_project_file(file)
    assert service.load_catalog() == []
    assert not [p for p in service.asset_root.rglob("*") if p.is_file()]


def test_data_url_recent_projects_batch_failure_removes_earlier_new_files(service):
    first = project("data:text/plain;base64,bmV3LWZpbGU=", "recent-first")
    second = project("data:image/png;base64,!!!!", "recent-second")
    payload = {"recent_projects": [first, second]}
    untouched = copy.deepcopy(payload)
    with pytest.raises(ProjectImportError, match="PROJECT_ASSET_DATA_URL_INVALID"):
        service.save_state(payload)
    assert service.load_catalog() == []
    assert not [p for p in service.asset_root.rglob("*") if p.is_file()]
    assert payload == untouched


@pytest.mark.parametrize("path", ["import", "detail", "state"])
def test_data_url_api_returns_actionable_422_without_payload_or_project_mutation(service, path):
    app = create_app()
    app.dependency_overrides[get_project_state_service] = lambda: service
    client = TestClient(app)
    payload = project("data:image/svg+xml;charset=utf-8;base64,PRIVATE-INVALID-PAYLOAD!")
    if path == "import":
        response = client.post("/api/project/projects/import", content=json.dumps(payload).encode(),
                               headers={"Content-Type": "application/octet-stream"})
    elif path == "detail":
        response = client.put(f"/api/project/projects/{payload['project_id']}", json=payload)
    else:
        response = client.post("/api/project/state", json={"project_metadata": {
            "projectId": payload["project_id"], "assetManifest": payload["asset_manifest"]}})
    assert response.status_code == 422
    assert "PROJECT_ASSET_DATA_URL_INVALID" in response.text
    assert "PRIVATE-INVALID-PAYLOAD" not in response.text
    assert service.load_catalog() == []
