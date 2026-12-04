import pytest
from pydantic import ValidationError

from app.models.commands import DialogCommand, NarrationCommand


@pytest.mark.parametrize("model,extra", [
    (DialogCommand, {"character_id": "alice"}),
    (NarrationCommand, {}),
])
def test_story_presentation_and_position_roundtrip(model, extra):
    command = model.model_validate({
        "text": "气泡对白", **extra, "presentation_mode": "bubble",
        "bubble_position": {"mode": "fixed", "x": 65, "y": 25},
        "clear_nvl_page_before": True,
    })
    data = command.model_dump(mode="json", exclude_none=True)
    assert data["bubble_position"] == {"mode": "fixed", "x": 65, "y": 25}
    assert model.model_validate(data).presentation_mode == "bubble"


@pytest.mark.parametrize("position", [
    {"mode": "fixed", "x": 101, "y": 25},
    {"mode": "fixed", "x": 50, "y": float("nan")},
    {"mode": "character", "offset_x": -101},
    {"mode": "fixed", "x": 50, "y": 20, "path": "arbitrary"},
    {"mode": "script", "code": "execute"},
])
def test_invalid_position_rejected(position):
    with pytest.raises(ValidationError):
        DialogCommand.model_validate({
            "character_id": "alice", "text": "无效坐标", "presentation_mode": "bubble",
            "bubble_position": position,
        })


def test_legacy_command_keeps_inherited_mode_unspecified():
    command = DialogCommand(character_id="alice", text="旧工程")
    assert command.model_dump(exclude_none=True).get("presentation_mode") is None
