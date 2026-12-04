"""Validation failures must not echo a nested provider configuration or its key."""

import pytest
from fastapi.testclient import TestClient

from app.main import create_app


@pytest.mark.parametrize(
    ("route", "body"),
    [
        ("/api/assistant/chat", {"question": "连接信息不完整"}),
        ("/api/assistant/creation/component", {"user_request": "连接信息不完整"}),
    ],
)
def test_invalid_provider_selection_never_reflects_request_credentials(route, body, caplog):
    # Deliberately missing connection_id. No valid provider/model call can start.
    sentinel = "local-validation-only-sentinel-NOT-A-REAL-KEY"
    body = {
        **body,
        "provider_selection": {
            "base_url": "http://127.0.0.1:1/v1",
            "model_id": "never-called",
            "api_key": sentinel,
        },
    }
    with TestClient(create_app()) as client:
        response = client.post(route, json=body)

    assert response.status_code == 422
    assert response.headers["X-AgentVN-Error-Logged"] == "1"
    detail = response.json()["detail"]
    assert any(item["loc"] == ["body", "provider_selection", "connection_id"] for item in detail)
    assert sentinel not in response.text, "A 422 response must not echo the provider key"
    assert all("input" not in item and "ctx" not in item for item in detail)
    assert sentinel not in caplog.text, "Validation logs must not contain the request's provider key"


def test_validation_response_retains_field_location_and_reason():
    with TestClient(create_app()) as client:
        response = client.post("/api/assistant/chat", json={})

    assert response.status_code == 422
    assert response.json()["detail"] == [
        {"type": "missing", "loc": ["body", "question"], "msg": "Field required"}
    ]
