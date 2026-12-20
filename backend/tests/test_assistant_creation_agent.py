"""Real multi-tool HTTP; only the external provider boundary is controlled."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from threading import Thread

from fastapi.testclient import TestClient
from app.ai.provider import AIProvider
from app.api.deps import get_ai_provider, get_app_settings
from app.core.config import Settings
from app.main import create_app


@contextmanager
def agent_endpoint(sequence_override=None, *, batch_size=1):
    assert isinstance(batch_size, int) and 1 <= batch_size <= 12
    calls = []
    sequence = sequence_override or [
        ("read_assistant_context", {}),
        ("build_assistant_draft", {"components": [{"name": "工具循环组件", "html": '<div class="root"><span>构建结果</span></div>'}]}),
        ("read_assistant_draft", {}),
        ("submit_assistant_component_draft", {"components": [{"name": "工具循环组件", "html": '<div class="root"><span>构建结果</span></div>'}]}),
    ]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args): pass
        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(payload)
            step = sum(message.get("role") == "tool" for message in payload.get("messages", []))
            batch = sequence[step:step + batch_size] or [sequence[-1]]
            message = {"role": "assistant", "content": None,
                "tool_calls": [{"id": f"call-{len(calls)}-{index}", "type": "function", "function": {
                    "name": name, "arguments": json.dumps(arguments, ensure_ascii=False)}}
                    for index, (name, arguments) in enumerate(batch)]}
            # Honour the actual protocol, rather than always gifting an Agent
            # a tool call even when it explicitly allows a text-only answer.
            if payload.get("tool_choice") == "auto":
                message = {"role": "assistant", "content": "我可以提供创作建议。"}
            body = json.dumps({"id": "agent-test", "object": "chat.completion", "created": 1, "model": "controlled-model",
                "choices": [{"index": 0, "finish_reason": "tool_calls" if message.get("tool_calls") else "stop",
                    "message": message}]}, ensure_ascii=False).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True); thread.start()
    try: yield f"http://127.0.0.1:{server.server_port}/v1", calls
    finally: server.shutdown(); server.server_close(); thread.join(5)


def test_actual_agent_context_build_read_submit_tools(tmp_path):
    with agent_endpoint() as (base_url, calls):
        settings = Settings(_env_file=None, DATABASE_PATH=str(tmp_path / "agent.db"), LLM_API_KEY="test-only-secret",
            LLM_BASE_URL=base_url, LLM_MODEL="controlled-model")
        app = create_app()
        app.dependency_overrides[get_app_settings] = lambda: settings
        app.dependency_overrides[get_ai_provider] = lambda: AIProvider(settings)
        with TestClient(app) as client:
            response = client.post("/api/assistant/creation/component", json={"user_request": "构建组件", "agent_tools": True})
            assert response.status_code == 200, "Actual model-callable tools must execute rather than be static help text"
            assert response.json()["components"][0]["name"] == "工具循环组件"
        assert len(calls) == 4
        assert {tool["function"]["name"] for tool in calls[0]["tools"]} >= {
            "read_assistant_context", "build_assistant_draft", "read_assistant_draft", "submit_assistant_component_draft"}
        assert calls[1]["messages"][-1]["role"] == "tool"
        assert all(call["tool_choice"] == "required" for call in calls)
        assert all(call["parallel_tool_calls"] is False for call in calls)
        assert "test-only-secret" not in json.dumps(calls)


def test_actual_provider_receives_full_parser_protocol_for_authorized_image_component(tmp_path):
    """The real SDK request carries usable syntax before any paid trial/error."""
    from app.api.routes_assistant import ASSISTANT_COMPONENT_MARKUP_PROTOCOL

    protocol = ASSISTANT_COMPONENT_MARKUP_PROTOCOL
    alias = "project-asset-1"
    proposal = {"components": [{
        "name": "授权图片信息卡", "screen_id": "title", "description": "",
        "html": protocol["example"]["html"].replace("AUTHORIZED_IMAGE_ALIAS", alias),
        "css": protocol["example"]["css"],
    }]}
    with agent_endpoint([("read_assistant_context", {}), ("build_assistant_draft", proposal),
                         ("submit_assistant_component_draft", proposal)]) as (base_url, calls):
        settings = Settings(_env_file=None, DATABASE_PATH=str(tmp_path / "disclosure.db"),
            LLM_API_KEY="test-only-secret", LLM_BASE_URL=base_url, LLM_MODEL="controlled-model")
        app = create_app()
        app.dependency_overrides[get_app_settings] = lambda: settings
        app.dependency_overrides[get_ai_provider] = lambda: AIProvider(settings)
        with TestClient(app) as client:
            response = client.post("/api/assistant/creation/component", json={
                "user_request": "使用我授权的图片创建关于卡", "agent_tools": True,
                "authorized_assets": [{"id": alias, "filename": "中文 徽章.png", "mime_type": "image/png"}],
            })
        assert response.status_code == 200
        assert response.json()["components"][0]["html"] == proposal["components"][0]["html"]
        assert len(calls) == 3
        for call in calls:
            system = next(m["content"] for m in call["messages"] if m["role"] == "system")
            assert 'data-quick-panel="背包"' in system and 'screen_id="player"' in system
            assert 'data-quick-panel' in protocol["attributes"]
            assert json.loads(system.split("\nCOMPONENT_MARKUP_PROTOCOL=", 1)[1]) == protocol
            user = next(m["content"] for m in call["messages"] if m["role"] == "user")
            assert alias in user
            assert "test-only-secret" not in system + user
            assert "预留校验、预览和最终提交" in user


def test_queued_agent_waits_for_actual_local_validation(tmp_path):
    import time
    proposal = {"components": [{"name": "校验草稿", "html": '<div class="root"><span>本机校验</span></div>'}]}
    sequence = [("build_assistant_draft", proposal), ("validate_assistant_draft", {}),
                ("submit_assistant_component_draft", proposal)]
    with agent_endpoint(sequence) as (base_url, calls):
        settings = Settings(_env_file=None, DATABASE_PATH=str(tmp_path / "local-tools.db"), LLM_API_KEY="test-only-secret",
            LLM_BASE_URL=base_url, LLM_MODEL="controlled-model")
        app = create_app(); app.dependency_overrides[get_app_settings] = lambda: settings
        app.dependency_overrides[get_ai_provider] = lambda: AIProvider(settings)
        with TestClient(app) as client:
            submitted = client.post("/api/assistant/creation/processes", json={"id": "agent-local",
                "project_id": "project-a", "project_title": "隔离A", "conversation_id": "conversation-a",
                "request": {"user_request": "构建并校验", "agent_tools": True}})
            assert submitted.status_code == 202
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                process = client.get("/api/assistant/creation/processes/agent-local").json()
                if process.get("localToolRequest") or process["status"] in {"completed", "failed"}: break
                time.sleep(0.02)
            assert process.get("localToolRequest"), "Validation must wait for the real owning Editor result"
            local = process["localToolRequest"]
            assert local["action"] == "validate_assistant_draft"
            assert len(calls) == 2
            assert process["status"] == "running"
            payload = {"request_id": local["id"], "project_id": "project-a", "conversation_id": "conversation-a",
                "result": {"ok": True, "status": "validated", "issues": [], "component_count": 1}}
            wrong = client.post("/api/assistant/creation/processes/agent-local/local-result", json={**payload, "project_id": "project-b"})
            assert wrong.status_code == 409
            accepted = client.post("/api/assistant/creation/processes/agent-local/local-result", json=payload)
            assert accepted.status_code == 200
            while time.monotonic() < deadline:
                process = client.get("/api/assistant/creation/processes/agent-local").json()
                if process["status"] in {"completed", "failed"}: break
                time.sleep(0.02)
            assert process["status"] == "completed"
            assert len(calls) == 3
            assert process["finalChecks"] == {"validation": {"status": "validated"}, "preview": {"status": "unverified"}}
            assert set(process["result"]) == {"components", "edits"}
            assert json.loads(calls[2]["messages"][-1]["content"])["status"] == "validated"
            assert process["toolEvents"][-1]["tool"] == "submit_assistant_component_draft"


def test_final_checks_require_matching_batch_and_complete_runtime_evidence():
    from app.models.assistant_creation import AssistantComponentDraftBatch
    from app.services.assistant_creation_local_tools import FinalProposalChecks

    batch = AssistantComponentDraftBatch.model_validate({"components": [
        {"name": "标题候选", "html": "<div>标题</div>"},
        {"name": "对白候选", "html": "<div>对白</div>", "screen_id": "player"},
    ]})
    changed = batch.model_copy(update={"components": list(reversed(batch.components))})
    receipt = {"ok": True, "status": "rendered", "component_count": 2, "preview": [
        {"screen": screen, "width": 1280, "height": 720, "components": 1,
         "images": 0, "missing_images": 0, "overflow": False, "clipped": False}
        for screen in ["title", "player"]
    ]}
    checks = FinalProposalChecks()
    checks.record("preview_assistant_draft", batch, receipt)
    assert checks.for_batch(batch)["preview"] == {"status": "rendered", "screens": ["player", "title"]}
    assert checks.for_batch(changed)["preview"] == {"status": "unverified"}

    checks.record("preview_assistant_draft", batch, {**receipt, "preview": receipt["preview"][:1]})
    assert checks.for_batch(batch)["preview"]["status"] == "unverified"
    checks.record("preview_assistant_draft", batch, {**receipt, "preview": [
        receipt["preview"][0], {**receipt["preview"][1], "clipped": True},
    ]})
    assert checks.for_batch(batch)["preview"]["status"] == "invalid"


def test_unknown_tool_and_iteration_limit_do_not_replay(tmp_path):
    for index, sequence in enumerate([[("read_arbitrary_file", {"path": "private"})], [("read_assistant_context", {})]]):
        with agent_endpoint(sequence) as (base_url, calls):
            settings = Settings(_env_file=None, DATABASE_PATH=str(tmp_path / f"blocked-{index}.db"),
                LLM_API_KEY="test-only-secret", LLM_BASE_URL=base_url, LLM_MODEL="controlled-model")
            app = create_app(); app.dependency_overrides[get_app_settings] = lambda: settings
            app.dependency_overrides[get_ai_provider] = lambda: AIProvider(settings)
            with TestClient(app) as client:
                response = client.post("/api/assistant/creation/component", json={"user_request": "测试工具边界", "agent_tools": True})
                assert response.status_code == 502
            assert len(calls) == (1 if index == 0 else 12)


def test_local_preview_result_is_bounded_and_cancelled_request_rejects_reply(tmp_path):
    import time
    proposal = {"components": [{"name": "本机预览", "html": '<div class="root"><span>预览</span></div>'}]}
    with agent_endpoint([("build_assistant_draft", proposal), ("preview_assistant_draft", {}),
                         ("submit_assistant_component_draft", proposal)]) as (base_url, calls):
        settings = Settings(_env_file=None, DATABASE_PATH=str(tmp_path / "cancel-preview.db"), LLM_API_KEY="test-only-secret",
            LLM_BASE_URL=base_url, LLM_MODEL="controlled-model")
        app = create_app(); app.dependency_overrides[get_app_settings] = lambda: settings
        app.dependency_overrides[get_ai_provider] = lambda: AIProvider(settings)
        with TestClient(app) as client:
            assert client.post("/api/assistant/creation/processes", json={"id": "cancel-local",
                "project_id": "a", "project_title": "A", "conversation_id": "ca",
                "request": {"user_request": "预览时取消", "agent_tools": True}}).status_code == 202
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                process = client.get("/api/assistant/creation/processes/cancel-local").json()
                if process.get("localToolRequest"): break
                time.sleep(0.02)
            local = process["localToolRequest"]
            payload = {"request_id": local["id"], "project_id": "a", "conversation_id": "ca",
                "result": {"ok": True, "status": "rendered", "issues": [], "component_count": 1,
                    "preview": [{"screen": "title", "width": 1280, "height": 720, "components": 1,
                        "images": 0, "missing_images": 0, "overflow": False, "clipped": False}]}}
            invalid = {**payload, "result": {**payload["result"], "preview": [{"path": "private"}]}}
            assert client.post("/api/assistant/creation/processes/cancel-local/local-result", json=invalid).status_code == 422
            client.post("/api/assistant/creation/processes/cancel-local/cancel")
            assert client.post("/api/assistant/creation/processes/cancel-local/local-result", json=payload).status_code == 409
            while time.monotonic() < deadline:
                process = client.get("/api/assistant/creation/processes/cancel-local").json()
                if process["status"] == "cancelled": break
                time.sleep(0.02)
            assert process["status"] == "cancelled"
            assert len(calls) == 2, "Cancelled local wait cannot continue the model"


def test_invalid_local_validation_can_be_corrected_before_submission(tmp_path):
    import time
    unsafe = {"components": [{"name": "不安全候选", "html": '<div class="root"><script>unsafe()</script></div>'}]}
    safe = {"components": [{"name": "修正候选", "html": '<div class="root"><span>修正</span></div>'}]}
    sequence = [("build_assistant_draft", unsafe), ("validate_assistant_draft", {}),
        ("build_assistant_draft", safe), ("validate_assistant_draft", {}), ("submit_assistant_component_draft", safe)]
    with agent_endpoint(sequence) as (base_url, calls):
        settings = Settings(_env_file=None, DATABASE_PATH=str(tmp_path / "repair.db"), LLM_API_KEY="test-only-secret",
            LLM_BASE_URL=base_url, LLM_MODEL="controlled-model")
        app = create_app(); app.dependency_overrides[get_app_settings] = lambda: settings
        app.dependency_overrides[get_ai_provider] = lambda: AIProvider(settings)
        with TestClient(app) as client:
            client.post("/api/assistant/creation/processes", json={"id": "repair-local", "project_id": "a", "project_title": "A",
                "conversation_id": "ca", "request": {"user_request": "修正非法结构", "agent_tools": True}})
            accepted_ids = set()
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                process = client.get("/api/assistant/creation/processes/repair-local").json()
                local = process.get("localToolRequest")
                if local and local["id"] not in accepted_ids:
                    ok = bool(accepted_ids)
                    payload = {"request_id": local["id"], "project_id": "a", "conversation_id": "ca",
                        "result": {"ok": ok, "status": "validated" if ok else "invalid", "component_count": 1,
                            "issues": [] if ok else ["script不在共享解析器安全子集"]}}
                    assert client.post("/api/assistant/creation/processes/repair-local/local-result", json=payload).status_code == 200
                    assert client.post("/api/assistant/creation/processes/repair-local/local-result", json=payload).status_code == 409
                    accepted_ids.add(local["id"])
                if process["status"] in {"completed", "failed"}: break
                time.sleep(0.02)
            assert process["status"] == "completed"
            assert process["result"]["components"][0]["name"] == "修正候选"
            assert len(accepted_ids) == 2 and len(calls) == 5
            assert json.loads(calls[2]["messages"][-1]["content"])["status"] == "invalid"
