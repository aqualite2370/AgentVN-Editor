import time
import sqlite3
import os
from pathlib import Path
from threading import Event
import pytest

from fastapi.testclient import TestClient

from app.api.deps import get_ai_provider, get_app_settings
from app.core.config import Settings
from app.main import create_app
from app.api import routes_assistant
from app.services.assistant_creation_queue import AssistantCreationQueue


@pytest.mark.parametrize("endpoint", ["/api/assistant/creation/processes", "/api/assistant/creation/processes/orphaned"])
def test_read_after_worker_exit_recovers_without_another_submission(tmp_path: Path, endpoint: str) -> None:
    settings = Settings(DATABASE_PATH=str(tmp_path / "orphaned.db"))
    provider = ControlledProvider()
    owner = AssistantCreationQueue(routes_assistant._open_creation_connection(settings))
    owner.enqueue(process_id="orphaned", project_id="project-a", project_title="工程 A",
                  conversation_id="conversation-a", payload={"user_request": "a"})
    assert owner.claim_next("terminated-worker") is not None
    owner.close()  # OS ownership is released; the result may not be replayed.
    app = create_app()
    app.dependency_overrides[get_app_settings] = lambda: settings
    app.dependency_overrides[get_ai_provider] = lambda: provider
    with TestClient(app) as client:
        response = client.get(endpoint)
        assert response.status_code == 200
        record = response.json()["processes"][0] if endpoint.endswith("processes") else response.json()
        assert record["status"] == "failed", "Restart must unlock without requiring another creation request"
        assert record["errorCode"] == "worker_lost"
        assert "result" not in record
        assert provider.calls == 0


def test_read_during_live_worker_keeps_lock_and_result_ownership(tmp_path: Path) -> None:
    settings = Settings(DATABASE_PATH=str(tmp_path / "live.db"))
    owner = AssistantCreationQueue(routes_assistant._open_creation_connection(settings))
    owner.enqueue(process_id="live", project_id="project-a", project_title="工程 A",
                  conversation_id="conversation-a", payload={"user_request": "a"})
    assert owner.claim_next("live-worker") is not None
    app = create_app()
    app.dependency_overrides[get_app_settings] = lambda: settings
    try:
        with TestClient(app) as client:
            for route in ["/api/assistant/creation/processes", "/api/assistant/creation/processes/live"]:
                response = client.get(route)
                record = response.json()["processes"][0] if route.endswith("processes") else response.json()
                assert record["status"] == "running"
        owner.complete("live", "live-worker", {"components": []})
    finally:
        owner.close()


@pytest.mark.parametrize("owner_pid, expected", [(os.getpid(), "queued"), (2**31 - 1, "failed")])
def test_read_expired_queued_task_checks_origin_process(tmp_path: Path, owner_pid: int, expected: str) -> None:
    settings = Settings(DATABASE_PATH=str(tmp_path / "queued-owner.db"))
    owner = AssistantCreationQueue(routes_assistant._open_creation_connection(settings))
    owner.enqueue(process_id="waiting", project_id="project-a", project_title="工程 A",
                  conversation_id="conversation-a", payload={"user_request": "a", "_creation_owner_pid": owner_pid})
    with owner.conn:
        owner.conn.execute("UPDATE assistant_creation_processes SET lease_until=0 WHERE id='waiting'")
    owner.close()
    app = create_app()
    app.dependency_overrides[get_app_settings] = lambda: settings
    with TestClient(app) as client:
        result = client.get("/api/assistant/creation/processes/waiting").json()
        assert result["status"] == expected


class ControlledProvider:
    def __init__(self) -> None:
        self.started = Event()
        self.release = Event()
        self.calls = 0

    def create_with_tools(self, model, system_prompt, user_prompt, selection=None):
        self.calls += 1
        self.started.set()
        assert self.release.wait(10), "controlled provider was not released"
        return model.model_validate({
            "name": "受控草稿",
            "description": "无真实模型调用",
            "html": '<div class="root"><span>完成</span></div>',
            "css": ".root { display: flex; }",
        })


def test_submit_is_async_and_a_second_client_can_cancel_without_credentials(tmp_path: Path) -> None:
    provider = ControlledProvider()
    app = create_app()
    app.dependency_overrides[get_app_settings] = lambda: Settings(
        DATABASE_PATH=str(tmp_path / "隔离 数据库.db"),
    )
    app.dependency_overrides[get_ai_provider] = lambda: provider
    with TestClient(app) as first, TestClient(app) as second:
        try:
            response = first.post("/api/assistant/creation/processes", json={
                "id": "process-test-01",
                "project_id": "project-a",
                "project_title": "测试工程",
                "conversation_id": "conversation-a",
                "request": {
                    "user_request": "构建组件",
                    "messages": [],
                    "provider_selection": {
                        "connection_id": "test", "model_id": "test",
                        "base_url": "http://127.0.0.1:1",
                        "api_key": "secret-that-must-not-reach-process-storage",
                    },
                },
            })
            assert response.status_code == 202
            assert response.json()["status"] in {"queued", "running"}
            if not provider.started.wait(5):
                runner = routes_assistant._creation_runners.get(
                    Path(tmp_path / "隔离 数据库.db").resolve(),
                )
                assert runner is not None, "submission must create a worker"
                conn = sqlite3.connect(tmp_path / "隔离 数据库.db")
                rows = conn.execute(
                    "select id, status, error_code, error_message from assistant_creation_processes"
                ).fetchall()
                conn.close()
                raise AssertionError(
                    f"worker did not start: alive={runner.thread.is_alive()}, "
                    f"requests={tuple(runner.requests)}, provider_matches={runner.provider is provider}, rows={rows}"
                )
            listed = second.get("/api/assistant/creation/processes")
            assert listed.status_code == 200
            assert listed.json()["processes"][0]["status"] == "running"
            assert "api_key" not in listed.text
            cancelled = second.post("/api/assistant/creation/processes/process-test-01/cancel")
            assert cancelled.status_code == 200
            assert cancelled.json()["status"] == "cancelling"
            provider.release.set()
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                result = second.get("/api/assistant/creation/processes/process-test-01")
                if result.json().get("status") == "cancelled":
                    break
                time.sleep(0.03)
            assert result.json()["status"] == "cancelled"
            assert result.json().get("result") is None
            assert provider.calls == 1
            assert b"secret-that-must-not-reach-process-storage" not in (tmp_path / "隔离 数据库.db").read_bytes()
        finally:
            provider.release.set()
