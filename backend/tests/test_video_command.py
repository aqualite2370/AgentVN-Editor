from app.models.scene import SceneBeat
from app.models.commands import BackgroundCommand, ShowImageCommand, VideoCommand
import pytest
from pydantic import ValidationError


def test_scene_beat_accepts_cutscene_video_command() -> None:
    scene = SceneBeat(
        scene_id="scene_video",
        title="Video",
        summary="A blocking cutscene.",
        chapter=1,
        commands=[
            {
                "type": "video",
                "video_id": "opening_movie",
                "video_fit": "cover",
                "fade_in_ms": 350,
                "fade_out_ms": 700,
            }
        ],
    )

    command = scene.commands[0]
    assert command.type == "video"
    assert command.video_id == "opening_movie"
    assert command.video_fit == "cover"
    assert command.fade_in_ms == 350
    assert command.fade_out_ms == 700


def test_video_choices_and_speaker_names_round_trip():
    clip = dict(count=2, rate=1.5, volume=0, start=0.2, to=1.1)
    scene = SceneBeat(scene_id="lake", title="渡口", summary="", chapter=1, commands=[
        dict(type="background", background_id="lake", playback={**clip, "count": 0}),
        dict(type="dialog", character_id="a", text="你好", speaker_mode="alias", speaker_alias="渡客"),
        dict(type="show_image", image_id="lake", playback={**clip, "end": "close"}),
        dict(type="dialog", character_id="a", text="再见", speaker_mode="hidden"),
        dict(type="video", video_id="lake", playback=clip),
    ])
    saved = SceneBeat.model_validate_json(scene.model_dump_json()).commands
    assert saved[0].playback.count == 0 and saved[1].speaker_alias == "渡客"
    assert saved[2].playback.end == "close" and saved[3].speaker_mode == "hidden"
    assert saved[4].playback.to == 1.1


def test_invalid_playback_is_rejected():
    loop = dict(count=0, rate=1, volume=0)
    with pytest.raises(ValidationError):
        VideoCommand(video_id="lake", playback=loop)
    with pytest.raises(ValidationError):
        ShowImageCommand(image_id="lake", playback={**loop, "end": "close"})
    with pytest.raises(ValidationError):
        BackgroundCommand(background_id="lake", playback={**loop, "to": 1, "start": 2})


@pytest.mark.parametrize("area", ["fullscreen", "inset", dict(x=5, y=15, width=95, height=72.5), None])
def test_media_area_round_trip(area):
    item = ShowImageCommand(image_id="frame", display_area=area)
    assert ShowImageCommand.model_validate_json(item.model_dump_json()).model_dump()["display_area"] == area


@pytest.mark.parametrize("area", ["unknown", dict(x=80, y=12, width=32, height=20), dict(x=0, y=0, width=0, height=8)])
def test_invalid_area_is_rejected(area):
    with pytest.raises(ValidationError):
        ShowImageCommand(image_id="frame", display_area=area)
