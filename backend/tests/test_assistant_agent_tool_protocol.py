"""Creation's real HTTP/API seam; only the external model is controlled.

The original paid responses were not retained. This is a deterministic protocol
reproduction, not a replay or a claim about their exact contents.
"""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import time
from threading import Thread

import pytest
from fastapi.testclient import TestClient

from app.ai.provider import AIProvider
from app.api.deps import get_ai_provider, get_app_settings
from app.core.config import Settings
from app.main import create_app
from tests.test_assistant_creation_authorization import AUTHORIZED_TARGET, submit_and_wait


@contextmanager
def choice_sensitive_endpoint(proposal, *, invalid_response=None, reply_batches=None):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(payload)
            call = {
                "id": "controlled-final", "type": "function",
                "function": {
                    "name": "submit_assistant_component_draft",
                    "arguments": json.dumps(proposal, ensure_ascii=False),
                },
            }
            message = {"role": "assistant", "content": None, "tool_calls": [call]}
            if reply_batches is not None:
                message["tool_calls"] = reply_batches[min(len(requests) - 1, len(reply_batches) - 1)]
            finish = "tool_calls"
            # With auto, this is a valid provider response, but the application
            # cannot use it. Even JSON in content must never bypass native tools.
            if payload["tool_choice"] == "auto" or invalid_response == "no_calls":
                message = {"role": "assistant", "content": json.dumps(proposal)}
                finish = "stop"
            elif invalid_response == "multiple_calls":
                message["tool_calls"].append({**call, "id": "controlled-duplicate"})
            elif invalid_response == "truncated":
                finish = "length"
            elif invalid_response == "unknown_tool":
                call["function"]["name"] = "read_private_file"
            response = {
                "id": "controlled", "object": "chat.completion", "created": 1,
                "model": "deepseek-chat",
                "choices": [{"index": 0, "finish_reason": finish, "message": message}],
            }
            body = json.dumps(response).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)
        assert not thread.is_alive()


def protocol_app(tmp_path, base_url):
    settings = Settings(
        _env_file=None, DATABASE_PATH=str(tmp_path / "协议隔离.db"),
        LLM_API_KEY="controlled-not-a-real-key",
        LLM_BASE_URL=base_url, LLM_MODEL="deepseek-chat",
    )
    app = create_app()
    app.dependency_overrides[get_app_settings] = lambda: settings
    app.dependency_overrides[get_ai_provider] = lambda: AIProvider(settings)
    return app


@pytest.mark.parametrize("queued", [False, True])
@pytest.mark.parametrize("existing_control", [False, True])
def test_native_agent_requires_tools_without_forcing_a_fixed_tool_order(
    tmp_path, queued, existing_control,
):
    proposal = (
        {"edits": [{"target_id": "target-1", "screen_id": "title", "label": "开始创作"}]}
        if existing_control else
        {"components": [{"name": "新组件", "html": '<div class="root"><span>创作</span></div>'}]}
    )
    payload = {"user_request": "提交本次授权范围内的提案", "agent_tools": True}
    if existing_control:
        payload["authorized_targets"] = [AUTHORIZED_TARGET]
    with choice_sensitive_endpoint(proposal) as (url, requests):
        with TestClient(protocol_app(tmp_path, url)) as client:
            if queued:
                result = submit_and_wait(client, payload)
                assert result["status"] == "completed", result
                assert result["toolEvents"][-1]["tool"] == "submit_assistant_component_draft"
                assert result["result"]["edits" if existing_control else "components"]
            else:
                response = client.post("/api/assistant/creation/component", json=payload)
                assert response.status_code == 200, response.text
                assert response.json()["edits" if existing_control else "components"]
        assert len(requests) == 1, "No potentially billable retries or hidden repair prompts"
        wire = requests[0]
        assert wire["tool_choice"] == "required"
        assert wire["parallel_tool_calls"] is False
        assert wire["thinking"] == {"type": "disabled"}
        assert len(wire["tools"]) >= 4, "The model, not the test, chooses the allowed next tool"
        assert "controlled-not-a-real-key" not in json.dumps(wire)


@pytest.mark.parametrize("invalid_response", [
    "no_calls", "multiple_calls", "truncated", "unknown_tool",
])
def test_invalid_tool_response_fails_without_execute_or_retry(tmp_path, invalid_response):
    proposal = {"components": [{"name": "不可接纳", "html": '<div class="root"></div>'}]}
    with choice_sensitive_endpoint(proposal, invalid_response=invalid_response) as (url, requests):
        with TestClient(protocol_app(tmp_path, url)) as client:
            result = submit_and_wait(client, {"user_request": "验证失败边界", "agent_tools": True})
        assert result["status"] == "failed"
        assert result["errorCode"] == "provider_error"
        assert result["toolEvents"] == [], "Invalid calls must not execute or produce successful proposals"
        assert result.get("result") is None
        assert len(requests) == 1
        assert "controlled-not-a-real-key" not in result["errorMessage"]
        if invalid_response in {"no_calls", "multiple_calls"}:
            count = 0 if invalid_response == "no_calls" else 2
            assert f"tool_calls={count}" in result["errorMessage"]
            assert "step=1" in result["errorMessage"]


def tool_call(name, arguments, call_id):
    return {
        "id": call_id, "type": "function",
        "function": {"name": name, "arguments": arguments if isinstance(arguments, str)
                     else json.dumps(arguments, ensure_ascii=False)},
    }


@pytest.mark.parametrize("queued", [False, True])
@pytest.mark.parametrize("existing_control", [False, True])
def test_valid_response_batch_executes_in_order_with_matched_tool_receipts(
    tmp_path, queued, existing_control,
):
    proposal = (
        {"edits": [{"target_id": "target-1", "screen_id": "title", "label": "批次创作"}]}
        if existing_control else
        {"components": [{"name": "批次组件", "html": '<div class="root"><span>构建</span></div>'}]}
    )
    batch = [
        tool_call("read_assistant_context", {}, "batch-context"),
        tool_call("build_assistant_draft", proposal, "batch-build"),
        tool_call("read_assistant_draft", {}, "batch-read"),
    ]
    final = [tool_call("submit_assistant_component_draft", proposal, "batch-final")]
    payload = {"user_request": "按授权构建隔离提案", "agent_tools": True}
    if existing_control:
        payload["authorized_targets"] = [AUTHORIZED_TARGET]
    with choice_sensitive_endpoint(proposal, reply_batches=[batch, final]) as (url, requests):
        with TestClient(protocol_app(tmp_path, url)) as client:
            if queued:
                process = submit_and_wait(client, payload)
                assert process["status"] == "completed", process
                result = process["result"]
                assert [event["tool"] for event in process["toolEvents"] if event["status"] == "completed"] == [
                    "read_assistant_context", "build_assistant_draft", "read_assistant_draft",
                    "submit_assistant_component_draft",
                ]
            else:
                response = client.post("/api/assistant/creation/component", json=payload)
                assert response.status_code == 200, response.text
                result = response.json()
            assert result["edits" if existing_control else "components"]
        assert len(requests) == 2, "A batch is one response, not a hidden retry or one request per tool"
        messages = requests[1]["messages"][2:]
        assert [call["id"] for call in messages[0]["tool_calls"]] == [call["id"] for call in batch]
        assert [message["tool_call_id"] for message in messages[1:]] == [call["id"] for call in batch]
        assert json.loads(messages[-1]["content"])["draft"]["edits" if existing_control else "components"]
        assert all(request["parallel_tool_calls"] is False for request in requests)
        assert "controlled-not-a-real-key" not in json.dumps(requests)


@pytest.mark.parametrize("invalid", [
    "unknown-last", "duplicate-id", "bad-json", "bad-schema", "unauthorized-target",
    "unauthorized-asset", "final-before-last", "over-budget", "duplicate-prior-id",
])
def test_whole_batch_preflight_rejects_before_any_current_batch_tool(tmp_path, invalid):
    proposal = {"components": [{"name": "隔离候选", "html": '<div class="root"></div>'}]}
    batch = [tool_call("read_assistant_context", {}, "safe-first")]
    tail = tool_call("build_assistant_draft", proposal, "tail")
    if invalid == "unknown-last":
        tail["function"]["name"] = "read_private_file"
    elif invalid == "duplicate-id":
        tail["id"] = "safe-first"
    elif invalid == "bad-json":
        tail["function"]["arguments"] = '{"components":'
    elif invalid == "bad-schema":
        tail = tool_call("read_assistant_context", {"private_path": "not-authorized"}, "tail")
    elif invalid == "unauthorized-target":
        tail = tool_call("build_assistant_draft", {"edits": [
            {"target_id": "not-authorized", "screen_id": "title", "label": "越权"},
        ]}, "tail")
    elif invalid == "unauthorized-asset":
        tail = tool_call("build_assistant_draft", {"components": [
            {"name": "越权图片", "html": '<div><img data-asset="not-authorized"/></div>'},
        ]}, "tail")
    elif invalid == "final-before-last":
        batch = [tool_call("submit_assistant_component_draft", proposal, "premature-submit")]
    batch.append(tail)
    if invalid == "over-budget":
        batch = [tool_call("read_assistant_context", {}, f"read-{index}") for index in range(13)]
    batches = [batch]
    if invalid == "duplicate-prior-id":
        batches = [[tool_call("read_assistant_context", {}, "safe-first")], batch]
    with choice_sensitive_endpoint(proposal, reply_batches=batches) as (url, requests):
        with TestClient(protocol_app(tmp_path, url)) as client:
            result = submit_and_wait(client, {"user_request": "检查批次边界", "agent_tools": True})
        assert result["status"] == "failed", result
        assert result.get("result") is None
        expected_prior_events = 2 if invalid == "duplicate-prior-id" else 0
        assert len(result["toolEvents"]) == expected_prior_events, result
        assert len(requests) == len(batches), "A rejected batch never triggers a paid repair request"
        assert "controlled-not-a-real-key" not in result["errorMessage"]


def test_execution_budget_counts_tools_across_response_batches(tmp_path):
    proposal = {"components": [{"name": "未提交", "html": "<div></div>"}]}
    batches = [
        [tool_call("read_assistant_context", {}, f"batch-{batch}-{index}") for index in range(6)]
        for batch in range(2)
    ]
    with choice_sensitive_endpoint(proposal, reply_batches=batches) as (url, requests):
        with TestClient(protocol_app(tmp_path, url)) as client:
            result = submit_and_wait(client, {"user_request": "验证实际工具总额", "agent_tools": True})
        assert result["status"] == "failed"
        assert result.get("result") is None
        assert len([event for event in result["toolEvents"] if event["status"] == "completed"]) == 12
        assert len(requests) == 2, "Exhausting twelve actual tools must not permit twelve batches"


def test_batch_exceeding_remaining_budget_executes_none_of_that_batch(tmp_path):
    proposal = {"components": [{"name": "未提交", "html": "<div></div>"}]}
    batches = [
        [tool_call("read_assistant_context", {}, f"first-{index}") for index in range(6)],
        [tool_call("read_assistant_draft", {}, f"second-{index}") for index in range(7)],
    ]
    with choice_sensitive_endpoint(proposal, reply_batches=batches) as (url, requests):
        with TestClient(protocol_app(tmp_path, url)) as client:
            result = submit_and_wait(client, {"user_request": "检查剩余额度", "agent_tools": True})
        assert result["status"] == "failed"
        assert len([event for event in result["toolEvents"] if event["status"] == "completed"]) == 6
        assert len(requests) == 2


def test_final_submission_can_follow_read_in_same_valid_response(tmp_path):
    proposal = {"components": [{"name": "单批提交", "html": "<div></div>"}]}
    batch = [tool_call("read_assistant_context", {}, "context"),
             tool_call("submit_assistant_component_draft", proposal, "final")]
    with choice_sensitive_endpoint(proposal, reply_batches=[batch]) as (url, requests):
        with TestClient(protocol_app(tmp_path, url)) as client:
            process = submit_and_wait(client, {"user_request": "提交隔离草稿", "agent_tools": True})
        assert process["status"] == "completed", process
        assert process["result"]["components"][0]["name"] == "单批提交"
        assert len(requests) == 1


def test_cancel_between_batch_calls_does_not_execute_remaining_tools(tmp_path):
    from app.schemas.requests import AssistantComponentDraftRequest
    from app.services.assistant_creation_agent import run_creation_agent
    from app.core.errors import AIProviderError

    proposal = {"components": [{"name": "取消后不可提交", "html": "<div></div>"}]}
    batch = [tool_call("read_assistant_context", {}, "context"),
             tool_call("submit_assistant_component_draft", proposal, "final")]
    cancelled, events = [False], []

    def on_event(name, status):
        events.append((name, status))
        if name == "read_assistant_context" and status == "completed":
            cancelled[0] = True

    with choice_sensitive_endpoint(proposal, reply_batches=[batch]) as (url, requests):
        settings = Settings(
            _env_file=None, DATABASE_PATH=str(tmp_path / "cancel.db"),
            LLM_API_KEY="controlled-not-a-real-key", LLM_BASE_URL=url, LLM_MODEL="deepseek-chat",
        )
        with pytest.raises(AIProviderError, match="取消"):
            run_creation_agent(
                AIProvider(settings), AssistantComponentDraftRequest(user_request="取消批次"),
                "受限创造", "仅隔离草稿", None, on_event=on_event, cancelled=lambda: cancelled[0],
            )
        assert events == [("read_assistant_context", "started"), ("read_assistant_context", "completed")]
        assert len(requests) == 1


@pytest.mark.parametrize("cancel_during_validation", [False, True])
def test_batch_waits_for_real_owner_validation_and_preview_receipts(tmp_path, cancel_during_validation):
    proposal = {"components": [{"name": "本机批次", "html": '<div class="root"><span>校验</span></div>'}]}
    batch = [
        tool_call("build_assistant_draft", proposal, "build"),
        tool_call("validate_assistant_draft", {}, "validate"),
        tool_call("preview_assistant_draft", {}, "preview"),
    ]
    final = [tool_call("submit_assistant_component_draft", proposal, "final")]
    with choice_sensitive_endpoint(proposal, reply_batches=[batch, final]) as (url, requests):
        with TestClient(protocol_app(tmp_path, url)) as client:
            before = client.get("/api/project/state").json()
            response = client.post("/api/assistant/creation/processes", json={
                "id": "batch-local", "project_id": "project-a", "project_title": "隔离A",
                "conversation_id": "conversation-a", "request": {
                    "user_request": "校验及预览后形成隔离提案", "agent_tools": True,
                },
            })
            assert response.status_code == 202

            def wait_for(predicate):
                deadline = time.monotonic() + 8
                while time.monotonic() < deadline:
                    current = client.get("/api/assistant/creation/processes/batch-local").json()
                    if predicate(current):
                        return current
                    time.sleep(0.02)
                pytest.fail("Batch did not reach the actual expected queue/local-tool state")

            validation = wait_for(lambda value: value.get("localToolRequest"))["localToolRequest"]
            assert validation["action"] == "validate_assistant_draft"
            assert "story_controls" not in validation["draft"]
            assert validation["draft"]["components"][0]["name"] == "本机批次"
            assert len(requests) == 1, "No subsequent model request before actual local validation"
            payload = {
                "request_id": validation["id"], "project_id": "project-a",
                "conversation_id": "conversation-a",
                "result": {"ok": True, "status": "validated", "issues": [], "component_count": 1},
            }
            if cancel_during_validation:
                assert client.post("/api/assistant/creation/processes/batch-local/cancel").status_code == 200
                terminal = wait_for(lambda value: value["status"] in {"cancelled", "failed", "completed"})
                assert terminal["status"] == "cancelled", terminal
                assert terminal.get("result") is None
                assert client.post("/api/assistant/creation/processes/batch-local/local-result",
                                   json=payload).status_code == 409
                assert not any(event["tool"] in {"preview_assistant_draft", "submit_assistant_component_draft"}
                               for event in terminal["toolEvents"])
                assert len(requests) == 1
            else:
                wrong = {**payload, "project_id": "project-b"}
                assert client.post("/api/assistant/creation/processes/batch-local/local-result",
                                   json=wrong).status_code == 409
                assert client.post("/api/assistant/creation/processes/batch-local/local-result",
                                   json=payload).status_code == 200
                preview = wait_for(lambda value: (value.get("localToolRequest") or {}).get("action")
                                   == "preview_assistant_draft")["localToolRequest"]
                assert preview["id"] != validation["id"]
                assert preview["draft"] == validation["draft"]
                assert len(requests) == 1, "Preview is the next tool in the same response, not another model call"
                assert client.post("/api/assistant/creation/processes/batch-local/local-result", json={
                    **payload, "request_id": preview["id"],
                    "result": {"ok": True, "status": "rendered", "issues": [], "component_count": 1,
                        "preview": [{"screen": "title", "width": 1280, "height": 720, "components": 1,
                            "images": 0, "missing_images": 0, "overflow": False, "clipped": False}]},
                }).status_code == 200
                terminal = wait_for(lambda value: value["status"] in {"cancelled", "failed", "completed"})
                assert terminal["status"] == "completed", terminal
                assert terminal["result"]["components"][0]["name"] == "本机批次"
                assert len(requests) == 2
                receipts = [message for message in requests[1]["messages"] if message["role"] == "tool"]
                assert [receipt["tool_call_id"] for receipt in receipts] == ["build", "validate", "preview"]
                assert [json.loads(receipt["content"]).get("status") for receipt in receipts[1:]] == [
                    "validated", "rendered",
                ]
            assert client.get("/api/project/state").json() == before, "Agent calls never merge or save a project"
