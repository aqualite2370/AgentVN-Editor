from collections.abc import Iterator

from fastapi.testclient import TestClient

from app.api import routes_novel_ws
from app.core.errors import AIProviderError
from app.main import create_app
from app.services.novel_realtime import NovelRealtimeJob


def _fake_scan_stream(_request: object) -> Iterator[tuple[str, object]]:
    yield ("status", "scan started")
    yield ("delta", "hello")
    yield ("checkpoint", {"stage": "summary", "payload": {"summary": "ok"}})
    yield ("final", {"chunk_id": "chunk_1", "summary": "ok", "warnings": []})


def _fake_failure_stream(_request: object) -> Iterator[tuple[str, object]]:
    yield ("status", "scan started")
    raise AIProviderError("provider rejected token sk-secret1234567890")


def test_novel_websocket_streams_and_replays(monkeypatch) -> None:
    monkeypatch.setattr(routes_novel_ws.service, "stream_ai_scan_chunk", _fake_scan_stream)
    client = TestClient(create_app())
    job_id = "novel_job_ws_test"
    payload = {
        "document_id": "doc_1",
        "chunk_id": "chunk_1",
        "index": 0,
        "text": "hello",
        "start_offset": 0,
        "end_offset": 5,
    }

    with client.websocket_connect("/api/ws/novel") as websocket:
        assert websocket.receive_json()["type"] == "connected"
        websocket.send_json(
            {
                "command": "start_novel_job",
                "jobId": job_id,
                "requestId": "request_1",
                "operation": "scan_chunk",
                "payload": payload,
            }
        )

        seen: list[dict[str, object]] = []
        for _ in range(10):
            event = websocket.receive_json()
            seen.append(event)
            if event["type"] == "final":
                break

    assert [event["type"] for event in seen] == [
        "lifecycle",
        "agent_started",
        "lifecycle",
        "message_delta",
        "checkpoint",
        "final",
    ]
    assert seen[-1]["payload"] == {"chunk_id": "chunk_1", "summary": "ok", "warnings": []}

    with client.websocket_connect("/api/ws/novel") as websocket:
        assert websocket.receive_json()["type"] == "connected"
        websocket.send_json({"command": "subscribe_job", "jobId": job_id, "lastSeq": 3})
        replayed = websocket.receive_json()

    assert replayed["type"] == "message_delta"
    assert replayed["seq"] == 4


def test_novel_websocket_returns_diagnostic_sanitized_error(monkeypatch) -> None:
    monkeypatch.setattr(routes_novel_ws.service, "stream_ai_scan_chunk", _fake_failure_stream)
    client = TestClient(create_app())

    with client.websocket_connect("/api/ws/novel") as websocket:
        assert websocket.receive_json()["type"] == "connected"
        websocket.send_json(
            {
                "command": "start_novel_job",
                "jobId": "novel_job_ws_failure_test",
                "requestId": "request_failure",
                "operation": "scan_chunk",
                "payload": {
                    "document_id": "doc_1",
                    "chunk_id": "chunk_1",
                    "index": 0,
                    "text": "hello",
                    "start_offset": 0,
                    "end_offset": 5,
                },
            }
        )

        error_event = None
        for _ in range(8):
            event = websocket.receive_json()
            if event["type"] == "error":
                error_event = event
                break

    assert error_event is not None
    assert error_event["payload"]["code"] == "ai_provider_error"
    assert error_event["payload"]["operation"] == "scan_chunk"
    assert error_event["payload"]["exceptionType"] == "AIProviderError"
    assert "sk-***" in error_event["payload"]["message"]
    assert "sk-secret1234567890" not in error_event["payload"]["message"]


def test_novel_websocket_accepts_cancel_on_unsubscribed_connection(monkeypatch) -> None:
    from threading import Event
    calls = []
    release = Event()

    def stream(request):
        calls.append(request.chunk_id)
        yield "status", "started"
        assert release.wait(4)
        yield "final", {"chunk_id": request.chunk_id}

    monkeypatch.setattr(routes_novel_ws.service, "stream_ai_scan_chunk", stream)
    client = TestClient(create_app())
    job_id = "novel_job_ws_cancel_test"
    try:
        with client.websocket_connect("/api/ws/novel") as socket:
            socket.receive_json()
            socket.send_json({"command": "start_novel_job", "jobId": job_id, "operation": "scan_chunk",
                              "payload": {"document_id": "doc", "chunk_id": "fixture", "index": 0,
                                          "text": "hello", "start_offset": 0, "end_offset": 5}})
            for _ in range(3):
                socket.receive_json()
        with client.websocket_connect("/api/ws/novel") as socket:
            socket.receive_json()
            socket.send_json({"command": "cancel_job", "jobId": job_id, "requestId": "cancel_fixture"})
            ack = socket.receive_json()
            assert (ack["type"], ack["jobId"], ack["requestId"], ack["payload"]["accepted"]) == (
                "cancel_ack", job_id, "cancel_fixture", True)
            assert routes_novel_ws.novel_realtime_hub.get(job_id).cancel_requested.is_set()
        assert calls == ["fixture"]
    finally:
        release.set()


def test_expired_resume_point_is_private_and_rewind_returns_retained_result(monkeypatch) -> None:
    job = NovelRealtimeJob("fixture-job", "fixture-request", "blueprint", "adapter", "adapt_scene", buffer_limit=3)
    for index in range(5):
        job.next_event("message_delta", {"delta": str(index)})
    job.next_event("checkpoint", {"stage": "scene_beat"})
    job.next_event("final", {"retained": True})
    job.next_event("agent_completed", {"status": "completed"})
    job.status = "completed"
    monkeypatch.setattr(routes_novel_ws.novel_realtime_hub, "get", lambda job_id: job if job_id == job.job_id else None)
    client = TestClient(create_app())
    with client.websocket_connect("/api/ws/novel") as first, client.websocket_connect("/api/ws/novel") as second:
        first_id = first.receive_json()["requestId"]
        second.receive_json()
        first.send_json({"command": "subscribe_job", "jobId": job.job_id, "lastSeq": 7})
        assert first.receive_json()["type"] == "agent_completed"
        second.send_json({"command": "subscribe_job", "jobId": job.job_id, "lastSeq": 1})
        gap = second.receive_json()
        assert (gap["type"], gap["seq"], gap["jobId"], gap["requestId"]) == ("snapshot_required", 0, job.job_id, job.request_id)
        assert gap["payload"]["oldestSeq"] == 6
        first.send_json({"command": "ping", "requestId": first_id})
        assert first.receive_json()["type"] == "pong"
        second.send_json({"command": "subscribe_job", "jobId": job.job_id, "lastSeq": 0})
        replay = [second.receive_json() for _ in range(3)]
        assert [(event["type"], event["seq"]) for event in replay] == [("checkpoint", 6), ("final", 7), ("agent_completed", 8)]
        assert replay[1]["payload"] == {"retained": True}
        assert job.seq == 8
