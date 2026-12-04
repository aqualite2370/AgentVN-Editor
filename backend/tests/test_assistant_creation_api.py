from fastapi.testclient import TestClient
import pytest

from app.api.deps import get_ai_provider
from app.main import create_app
from app.models.assistant_creation import AssistantComponentDraftBatch
from app.schemas.requests import AssistantComponentDraftRequest
from pydantic import ValidationError


class StubProvider:
    def __init__(self) -> None:
        self.calls = 0

    def create_with_tools(self, response_model, system_prompt, user_prompt, selection=None):
        self.calls += 1
        return response_model.model_validate({
            "name": "首页操作组件",
            "description": "简洁的标题与存档入口。",
            "html": (
                '<div class="root"><span class="title">作品标题</span>'
                '<button type="button" class="button" data-action="open_save_load">'
                "存档</button></div>"
            ),
            "css": ".root { display: flex; flex-direction: column; gap: 8px; }",
        })


def test_assistant_component_draft_uses_registered_typed_tool() -> None:
    provider = StubProvider()
    provider.response_model_name = ""
    provider.system_prompt = ""
    provider.user_prompt = ""
    provider.selection = None

    def capture_response(response_model, system_prompt, user_prompt, selection=None):
        provider.response_model_name = response_model.__name__
        provider.system_prompt = system_prompt
        provider.user_prompt = user_prompt
        provider.selection = selection
        return StubProvider.create_with_tools(provider, response_model, system_prompt, user_prompt, selection)

    provider.create_with_tools = capture_response
    app = create_app()
    app.dependency_overrides[get_ai_provider] = lambda: provider
    client = TestClient(app)

    response = client.post(
        "/api/assistant/creation/component",
        json={
            "user_request": "构建标题页组件，包含标题和存档按钮。",
            "messages": [{"role": "user", "content": "按钮不要圆角。"}],
            "current_draft": None,
            "provider_selection": {
                "connection_id": "creation-test-connection",
                "model_id": "creation-test-model",
                "base_url": "http://127.0.0.1:9999/v1",
                "api_key": "test-only-key",
                "parameters": {"structured_mode": "json_object", "temperature": 0.2},
            },
        },
    )

    assert response.status_code == 200
    assert response.json()["components"][0]["name"] == "首页操作组件"
    assert provider.response_model_name == "AssistantComponentDraftBatch"
    assert "Novellia Agent" in provider.system_prompt
    assert "安全组件与布局修改提案" in provider.system_prompt
    assert "用户本次需求" in provider.user_prompt
    assert "组件或控件修改提案" in provider.user_prompt
    assert "按钮不要圆角。" in provider.user_prompt
    assert "test-only-key" not in provider.system_prompt
    assert "test-only-key" not in provider.user_prompt
    assert provider.selection.parameters.structured_mode == "tools"


def test_assistant_creation_prompt_includes_only_selected_element_targets() -> None:
    provider = StubProvider()
    provider.user_prompt = ""
    provider.system_prompt = ""

    def capture_response(response_model, system_prompt, user_prompt, selection=None):
        provider.system_prompt = system_prompt
        provider.user_prompt = user_prompt
        return response_model.model_validate({
            "edits": [{
                "target_id": "target-1",
                "screen_id": "title",
                "label": "进入故事",
            }],
        })

    provider.create_with_tools = capture_response
    app = create_app()
    app.dependency_overrides[get_ai_provider] = lambda: provider
    response = TestClient(app).post(
        "/api/assistant/creation/component",
        json={
            "user_request": "修改我选中的标题按钮。",
            "authorized_targets": [{
                "target_id": "target-1",
                "screen_id": "title",
                "component_type": "main_menu_start_button",
                "label": "开始游戏",
                "rect": {"x": 72, "y": 40, "width": 18, "height": 8},
            }],
        },
    )

    assert response.status_code == 200
    assert response.json()["edits"][0]["target_id"] == "target-1"
    assert "target-1" in provider.user_prompt
    assert "main_menu_start_button" in provider.user_prompt
    assert "private-component-id" not in provider.user_prompt
    assert "未授权任何现有控件" not in provider.user_prompt


def test_assistant_component_batch_is_bounded_and_accepts_legacy_single_shape() -> None:
    legacy = {
        "name": "兼容组件",
        "description": "旧协议",
        "html": '<div class="root">兼容</div>',
        "css": "",
    }
    normalized = AssistantComponentDraftBatch.model_validate(legacy)
    assert len(normalized.components) == 1
    assert normalized.components[0].name == "兼容组件"

    item = {**legacy, "name": "组件"}
    with pytest.raises(ValidationError):
        AssistantComponentDraftBatch.model_validate({"components": []})
    with pytest.raises(ValidationError):
        AssistantComponentDraftBatch.model_validate({"components": [item] * 17})


def test_assistant_creation_accepts_only_explicitly_authorized_element_edits() -> None:
    request = AssistantComponentDraftRequest.model_validate({
        "user_request": "调整所选标题按钮的位置和文案。",
        "authorized_targets": [{
            "target_id": "target-1",
            "screen_id": "title",
            "component_type": "main_menu_start_button",
            "label": "开始游戏",
            "rect": {"x": 72, "y": 40, "width": 18, "height": 8},
        }],
    })
    assert request.authorized_targets[0].target_id == "target-1"

    response = AssistantComponentDraftBatch.model_validate({
        "edits": [{
            "target_id": "target-1",
            "screen_id": "title",
            "label": "进入故事",
            "rect": {"x": 70, "y": 42, "width": 20, "height": 8},
        }],
    })
    assert response.edits[0].target_id == "target-1"

    with pytest.raises(ValidationError):
        AssistantComponentDraftRequest.model_validate({
            "user_request": "越权修改",
            "authorized_targets": [{
                "target_id": "private-component-id",
                "screen_id": "title",
                "component_type": "main_menu_start_button",
            }],
        })
    with pytest.raises(ValidationError):
        AssistantComponentDraftBatch.model_validate({
            "edits": [{
                "target_id": "target-1",
                "screen_id": "title",
                "component_type": "help_panel",
            }],
        })
    with pytest.raises(ValidationError):
        AssistantComponentDraftBatch.model_validate({
            "components": [{
                "name": "其他页组件",
                "description": "",
                "html": '<div class="root"><span>不同页面</span></div>',
                "css": "",
                "screen_id": "preferences",
            }],
            "edits": [{
                "target_id": "target-1",
                "screen_id": "title",
                "label": "进入故事",
            }],
        })


def test_assistant_creation_endpoint_returns_multiple_typed_candidates() -> None:
    class MultiProvider(StubProvider):
        def create_with_tools(self, response_model, system_prompt, user_prompt, selection=None):
            self.calls += 1
            component = {
                "name": "标题区",
                "description": "标题内容",
                "html": '<div class="root"><span>标题</span></div>',
                "css": "",
            }
            return response_model.model_validate({
                "components": [component, {**component, "name": "操作区", "description": "标题操作"}],
            })

    provider = MultiProvider()
    app = create_app()
    app.dependency_overrides[get_ai_provider] = lambda: provider
    response = TestClient(app).post(
        "/api/assistant/creation/component",
        json={"user_request": "拆分创建标题区和操作区"},
    )

    assert response.status_code == 200
    assert [item["name"] for item in response.json()["components"]] == ["标题区", "操作区"]


def test_assistant_creation_rejects_project_context_and_overlong_requests() -> None:
    provider = StubProvider()
    app = create_app()
    app.dependency_overrides[get_ai_provider] = lambda: provider
    client = TestClient(app)

    project_context_response = client.post(
        "/api/assistant/creation/component",
        json={
            "user_request": "仅构建组件",
            "project_id": "must-not-be-accepted",
        },
    )
    overlong_response = client.post(
        "/api/assistant/creation/component",
        json={"user_request": "x" * 4001},
    )

    assert project_context_response.status_code == 422
    assert overlong_response.status_code == 422
    assert provider.calls == 0, "无效或越权请求不得触发模型调用"


def test_assistant_creation_receives_only_explicitly_selected_component_context() -> None:
    provider = StubProvider()
    provider.response_model_name = ""
    provider.system_prompt = ""
    provider.user_prompt = ""

    def capture_response(response_model, system_prompt, user_prompt, selection=None):
        provider.system_prompt = system_prompt
        provider.user_prompt = user_prompt
        return StubProvider.create_with_tools(provider, response_model, system_prompt, user_prompt, selection)

    provider.create_with_tools = capture_response
    app = create_app()
    app.dependency_overrides[get_ai_provider] = lambda: provider
    client = TestClient(app)
    response = client.post(
        "/api/assistant/creation/component",
        json={
            "user_request": "沿用已选组件中的徽章图片，重新设计标题卡。",
            "authorized_components": [{
                "id": "personal-title-card",
                "name": "标题卡",
                "description": "用户明确选入本会话的组件。",
                "html": '<div class="root"><img class="icon" data-asset="badge-1" /></div>',
                "css": ".root { display: flex; }",
                "assets": [{
                    "id": "badge-1",
                    "filename": "徽章.png",
                    "mime_type": "image/png",
                }],
            }],
        },
    )

    assert response.status_code == 200
    assert "用户明确选入本会话的组件" in provider.user_prompt
    assert "badge-1" in provider.user_prompt
    assert "API 密钥" not in provider.user_prompt
    assert "api_key" not in provider.user_prompt

    invalid = client.post(
        "/api/assistant/creation/component",
        json={
            "user_request": "使用素材",
            "authorized_components": [{
                "id": "selected",
                "name": "组件",
                "description": "",
                "html": "<div />",
                "css": "",
                "assets": [],
                "bytes": "未授权的任意数据",
            }],
        },
    )
    assert invalid.status_code == 422, "素材字节或任意隐藏字段不得进入 Agent 的工具上下文"
