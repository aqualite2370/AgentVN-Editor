"""Creation proposals must respect the exact request's authorization boundary."""

from pathlib import Path
import time

import pytest

from fastapi.testclient import TestClient

from app.api.deps import get_ai_provider, get_app_settings
from app.core.config import Settings
from app.main import create_app


AUTHORIZED_TARGET = {
    "target_id": "target-1", "screen_id": "title",
    "component_type": "main_menu_start_button", "label": "开始游戏",
    "rect": {"x": 72, "y": 40, "width": 18, "height": 8},
}


class ProposalProvider:
    """Controlled external-model boundary; all API and queue code stays real."""

    def __init__(self, proposal: dict) -> None:
        self.proposal = proposal

    def create_with_tools(self, model, system_prompt, user_prompt, selection=None):
        return model.model_validate(self.proposal)


def creation_client(tmp_path: Path, proposal: dict) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_ai_provider] = lambda: ProposalProvider(proposal)
    app.dependency_overrides[get_app_settings] = lambda: Settings(
        DATABASE_PATH=str(tmp_path / "独立 创造授权.db"),
    )
    return TestClient(app)


def test_creation_rejects_model_edit_without_user_authorization(tmp_path: Path) -> None:
    with creation_client(tmp_path, {"edits": [{
        "target_id": "target-1", "screen_id": "title", "label": "越权修改",
    }]}) as client:
        response = client.post("/api/assistant/creation/component", json={
            "user_request": "只创建一个新组件；未授权修改原有控件。",
        })
    assert response.status_code == 502, "Unauthorized model proposals must not be returned as successful drafts"
    assert response.json()["code"] == "ai_provider_error"
    assert "未授权" in response.json()["message"]


def test_project_image_requires_explicit_metadata_authorization(tmp_path: Path) -> None:
    proposal = {"components": [{
        "name": "工程图标", "html": '<div><img data-asset="project-asset-1" /></div>', "css": "",
    }]}
    request = {"user_request": "构建含我选中图片的组件", "authorized_assets": [{
        "id": "project-asset-1", "filename": "中文 徽章.png", "mime_type": "image/png",
    }]}
    with creation_client(tmp_path, proposal) as client:
        accepted = client.post("/api/assistant/creation/component", json=request)
        assert accepted.status_code == 200, "Explicitly authorized project image must be supported"
        denied = client.post("/api/assistant/creation/component", json={"user_request": "授权已撤销"})
        assert denied.status_code == 502, "Unselected image must not become a successful proposal"
        assert "未授权" in denied.json()["message"]


def test_project_image_authorization_queue_and_forged_alias(tmp_path: Path) -> None:
    proposal = {"components": [{"name": "工程图标", "html": '<div><img data-asset="project-asset-2" /></div>'}]}
    with creation_client(tmp_path, proposal) as client:
        result = submit_and_wait(client, {"user_request": "只能使用选中的第一张图片", "authorized_assets": [{
            "id": "project-asset-1", "filename": "图片.png", "mime_type": "image/png",
        }]})
        assert result["status"] == "failed"
        assert result["errorCode"] == "proposal_not_authorized"
        assert "未授权" in result["errorMessage"]


def test_project_image_context_rejects_bytes_paths_and_duplicate_aliases(tmp_path: Path) -> None:
    asset = {"id": "project-asset-1", "filename": "图片.png", "mime_type": "image/png"}
    with creation_client(tmp_path, {"components": [{"name": "安全", "html": "<div>安全</div>"}]}) as client:
        for context in [[{**asset, "bytes": [1, 2, 3]}], [{**asset, "filename": "C:\\private\\image.png"}], [asset, asset]]:
            response = client.post("/api/assistant/creation/component", json={
                "user_request": "校验工程素材上下文", "authorized_assets": context,
            })
            assert response.status_code == 422


def test_authorized_component_package_assets_still_work(tmp_path: Path) -> None:
    with creation_client(tmp_path, {"components": [{
        "name": "旧组件图片", "html": '<div><img data-asset="selected-1-badge" /></div>',
    }]}) as client:
        response = client.post("/api/assistant/creation/component", json={"user_request": "沿用个人包授权", "authorized_components": [{
            "id": "selected-1", "name": "个人徽章", "html": "<div></div>",
            "assets": [{"id": "selected-1-badge", "filename": "徽章.png", "mime_type": "image/png"}],
        }]})
        assert response.status_code == 200


def test_project_image_disclosure_matches_actual_model_prompt(tmp_path: Path) -> None:
    app = create_app()
    captured = {}

    class PromptProvider:
        def create_with_tools(self, model, system_prompt, user_prompt, selection=None):
            captured.update(system=system_prompt, user=user_prompt)
            return model.model_validate({"components": [{
                "name": "工程图片", "html": '<div class="root"><img data-asset="project-asset-1" /></div>',
            }]})

    app.dependency_overrides[get_ai_provider] = lambda: PromptProvider()
    app.dependency_overrides[get_app_settings] = lambda: Settings(DATABASE_PATH=str(tmp_path / "prompt.db"))
    with TestClient(app) as client:
        response = client.post("/api/assistant/creation/component", json={
            "user_request": "使用选中图片", "authorized_assets": [{
                "id": "project-asset-1", "filename": "授权.png", "mime_type": "image/png",
            }],
        })
        assert response.status_code == 200
    assert "img" in captured["system"], "The real agent prompt must expose the supported image element"
    assert "authorized_assets" in captured["system"], "Selected project pictures need an explicit prompt capability"
    assert "project-asset-1" in captured["user"]
    assert "授权.png" in captured["user"]
    assert "不得引用图片或工程素材" not in captured["user"]


def test_partial_geometry_patch_cannot_move_authorized_control_outside_canvas(tmp_path: Path) -> None:
    with creation_client(tmp_path, {"edits": [{
        "target_id": "target-1", "screen_id": "title", "rect": {"x": 90},
    }]}) as client:
        response = client.post("/api/assistant/creation/component", json={
            "user_request": "向右移动选中的开始按钮。",
            "authorized_targets": [AUTHORIZED_TARGET],
        })
    assert response.status_code == 502, "The final rect (90 + original width 18) must remain inside the canvas"
    assert "画布" in response.json()["message"]


def test_authorized_partial_geometry_remains_partial_in_public_response(tmp_path: Path) -> None:
    with creation_client(tmp_path, {"edits": [{
        "target_id": "target-1", "screen_id": "title", "rect": {"x": 70},
    }]}) as client:
        response = client.post("/api/assistant/creation/component", json={
            "user_request": "只调整开始按钮的横向位置。",
            "authorized_targets": [AUTHORIZED_TARGET],
        })
    assert response.status_code == 200
    assert response.json()["edits"] == [{
        "target_id": "target-1", "screen_id": "title", "rect": {"x": 70},
    }], "Absent proposal fields must not become null writes rejected by the editor"


def submit_and_wait(client: TestClient, request: dict) -> dict:
    submitted = client.post("/api/assistant/creation/processes", json={
        "id": "authorization-process", "project_id": "isolated-project",
        "project_title": "隔离授权工程", "conversation_id": "isolated-conversation",
        "request": request,
    })
    assert submitted.status_code == 202
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        response = client.get("/api/assistant/creation/processes/authorization-process")
        assert response.status_code == 200
        if response.json()["status"] in {"completed", "failed", "cancelled"}:
            return response.json()
        time.sleep(0.02)
    pytest.fail("The isolated owned queue never reached a terminal state")


def test_queue_marks_unauthorized_model_result_failed_without_result(tmp_path: Path) -> None:
    with creation_client(tmp_path, {"edits": [{
        "target_id": "target-1", "screen_id": "title", "label": "越权修改",
    }]}) as client:
        result = submit_and_wait(client, {"user_request": "创建新组件，未授权原控件。"})
        listed = client.get("/api/assistant/creation/processes").json()["processes"]
    assert result["status"] == "failed"
    assert result["errorCode"] == "proposal_not_authorized"
    assert "result" not in result
    assert "未授权" in result["errorMessage"]
    assert listed[0]["status"] == "failed"


def test_queue_keeps_authorized_partial_result_compatible_with_editor(tmp_path: Path) -> None:
    with creation_client(tmp_path, {"edits": [{
        "target_id": "target-1", "screen_id": "title", "rect": {"x": 70},
    }]}) as client:
        result = submit_and_wait(client, {
            "user_request": "只调整所选按钮位置。", "authorized_targets": [AUTHORIZED_TARGET],
        })
    assert result["status"] == "completed"
    assert result["result"]["edits"] == [{
        "target_id": "target-1", "screen_id": "title", "rect": {"x": 70},
    }]


@pytest.mark.parametrize("queued", [False, True])
def test_authorized_alias_cannot_be_reused_on_another_page(tmp_path: Path, queued: bool) -> None:
    with creation_client(tmp_path, {"edits": [{
        "target_id": "target-1", "screen_id": "preferences", "label": "错页修改",
    }]}) as client:
        request = {"user_request": "只调整标题页按钮。", "authorized_targets": [AUTHORIZED_TARGET]}
        if queued:
            result = submit_and_wait(client, request)
            assert result["status"] == "failed"
            assert result["errorCode"] == "proposal_not_authorized"
            assert "result" not in result
        else:
            response = client.post("/api/assistant/creation/component", json=request)
            assert response.status_code == 502
            assert "未授权" in response.json()["message"]


def test_geometry_requires_original_rect_but_label_only_does_not(tmp_path: Path) -> None:
    target = {key: value for key, value in AUTHORIZED_TARGET.items() if key != "rect"}
    request = {"user_request": "调整所选控件。", "authorized_targets": [target]}
    with creation_client(tmp_path, {"edits": [{
        "target_id": "target-1", "screen_id": "title", "rect": {"x": 50},
    }]}) as client:
        response = client.post("/api/assistant/creation/component", json=request)
        assert response.status_code == 502
        assert "原始位置" in response.json()["message"]
    with creation_client(tmp_path, {"edits": [{
        "target_id": "target-1", "screen_id": "title", "label": "进入故事",
    }]}) as client:
        response = client.post("/api/assistant/creation/component", json=request)
        assert response.status_code == 200
        assert response.json()["edits"] == [{
            "target_id": "target-1", "screen_id": "title", "label": "进入故事",
        }]


def test_invalid_queued_request_is_validation_error_and_creates_no_process(tmp_path: Path) -> None:
    with creation_client(tmp_path, {"edits": [{
        "target_id": "target-1", "screen_id": "title", "label": "不得执行",
    }]}) as client:
        response = client.post("/api/assistant/creation/processes", json={
            "id": "invalid-request", "project_id": "isolated-project",
            "project_title": "隔离工程", "conversation_id": "isolated-conversation",
            "request": {"user_request": "构建", "project_files": ["未授权路径"]},
        })
        assert response.status_code == 422
        assert client.get("/api/assistant/creation/processes").json()["processes"] == []
