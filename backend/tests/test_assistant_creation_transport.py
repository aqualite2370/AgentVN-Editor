"""Real native-tool HTTP transport, durable queue and authorization boundary.

Only the external model server is controlled. These tests do not spend tokens,
read credentials or prove the quality of a real model's generated proposal.
"""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from threading import Thread

import pytest
from fastapi.testclient import TestClient

from app.ai.provider import AIProvider
from app.api.deps import get_ai_provider, get_app_settings
from app.core.config import Settings
from app.main import create_app
from tests.test_assistant_creation_authorization import AUTHORIZED_TARGET, submit_and_wait


@contextmanager
def model_endpoint(proposal: dict):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append({"path": self.path, "body": payload})
            response = {
                "id": "controlled-completion", "object": "chat.completion", "created": 1,
                "model": "controlled-model",
                "choices": [{"index": 0, "finish_reason": "tool_calls", "message": {
                    "role": "assistant", "content": None, "tool_calls": [{
                        "id": "controlled-call", "type": "function", "function": {
                            "name": "submit_assistant_component_draft",
                            "arguments": json.dumps(proposal, ensure_ascii=False),
                        },
                    }],
                }}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            }
            body = json.dumps(response, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    worker = Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", requests
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=5)
        assert not worker.is_alive(), "The test-owned HTTP server must be cleaned up"


@pytest.mark.parametrize("queued", [False, True])
@pytest.mark.parametrize("authorized", [False, True])
def test_native_tool_roundtrip_preserves_authorization_and_partial_patch(
    tmp_path: Path, queued: bool, authorized: bool,
) -> None:
    proposal = {"edits": [{"target_id": "target-1", "screen_id": "title", "rect": {"x": 70}}]}
    with model_endpoint(proposal) as (base_url, requests):
        settings = Settings(
            _env_file=None, DATABASE_PATH=str(tmp_path / "真实 HTTP 隔离.db"),
            LLM_API_KEY="test-only-secret", LLM_BASE_URL=base_url, LLM_MODEL="controlled-model",
            EMBEDDING_API_KEY="test-only-secret", EMBEDDING_BASE_URL=base_url,
        )
        provider = AIProvider(settings)
        app = create_app()
        app.dependency_overrides[get_app_settings] = lambda: settings
        app.dependency_overrides[get_ai_provider] = lambda: provider
        request = {"user_request": "只移动本次选中的按钮。"}
        if authorized:
            request["authorized_targets"] = [AUTHORIZED_TARGET]
        with TestClient(app) as client:
            if queued:
                result = submit_and_wait(client, request)
                assert result["status"] == ("completed" if authorized else "failed")
                if authorized:
                    assert result["result"]["edits"] == proposal["edits"]
                else:
                    assert result["errorCode"] == "proposal_not_authorized"
                    assert "result" not in result
                # Completion is durable, independent of the original client.
                with TestClient(app) as second:
                    assert second.get("/api/assistant/creation/processes/authorization-process").json() == result
            else:
                response = client.post("/api/assistant/creation/component", json=request)
                assert response.status_code == (200 if authorized else 502)
                if authorized:
                    assert response.json()["edits"] == proposal["edits"]
        assert len(requests) == 1, "An authorization rejection must not cause extra billable retries"
        wire = requests[0]
        assert wire["path"] == "/v1/chat/completions"
        assert [tool["function"]["name"] for tool in wire["body"]["tools"]] == ["submit_assistant_component_draft"]
        assert wire["body"]["tool_choice"]["function"]["name"] == "submit_assistant_component_draft"
        prompt = json.dumps(wire["body"]["messages"], ensure_ascii=False)
        assert "test-only-secret" not in prompt
        assert "isolated-project" not in prompt
        assert "isolated-conversation" not in prompt
        assert ("main_menu_start_button" in prompt) is authorized
        assert b"test-only-secret" not in settings.resolved_database_path.read_bytes() if queued else True


@pytest.mark.parametrize("authorized", [False, True])
def test_project_picture_native_http_tool_and_queue(tmp_path: Path, authorized: bool) -> None:
    proposal = {"components": [{"name": "图片组件", "description": "逐会话授权图片", "screen_id": "title",
        "html": '<div class="root"><img class="image" data-asset="project-asset-1" /></div>',
        "css": ".root { display: flex; } .image { width: 24px; height: 24px; }"}]}
    with model_endpoint(proposal) as (base_url, requests):
        settings = Settings(_env_file=None, DATABASE_PATH=str(tmp_path / "project-assets-http.db"),
            LLM_API_KEY="test-only-secret", LLM_BASE_URL=base_url, LLM_MODEL="controlled-model")
        app = create_app()
        app.dependency_overrides[get_app_settings] = lambda: settings
        app.dependency_overrides[get_ai_provider] = lambda: AIProvider(settings)
        payload = {"user_request": "构建图片组件"}
        if authorized:
            payload["authorized_assets"] = [{"id": "project-asset-1", "filename": "授权图片.png", "mime_type": "image/png"}]
        with TestClient(app) as client:
            result = submit_and_wait(client, payload)
            assert result["status"] == ("completed" if authorized else "failed")
            if authorized:
                assert result["result"]["components"] == proposal["components"]
            else:
                assert result["errorCode"] == "proposal_not_authorized"
                assert "result" not in result
        assert len(requests) == 1, "Unauthorized images cannot cause extra potentially billable retries"
        wire = requests[0]["body"]
        assert [tool["function"]["name"] for tool in wire["tools"]] == ["submit_assistant_component_draft"]
        prompt = json.dumps(wire["messages"], ensure_ascii=False)
        assert ("授权图片.png" in prompt) is authorized
        assert "test-only-secret" not in prompt
        assert "isolated-project" not in prompt
        assert "data:image" not in prompt
