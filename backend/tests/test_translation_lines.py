import json
from unittest.mock import Mock

import pytest
from fastapi import HTTPException

from app.api.routes_translation import TranslateRequest, TranslationLine, translate_lines, validated_lines
from app.core.errors import AIProviderError


def sample():
    return [TranslationLine(id='a', speaker='A', text='等一下，[name]！'),
            TranslationLine(id='b', speaker='B', text='等一下，[name]！')]


def test_repeated_lines_with_different_speakers_and_reordered_results():
    lines = [{'id': 'b', 'text': 'Stop, [name]!'}, {'id': 'a', 'text': 'Wait, [name]!'}]
    result = validated_lines('```json\n' + json.dumps({'lines': lines}) + '\n```', sample())
    assert result == lines[::-1]


@pytest.mark.parametrize('bad', [None, [], [{'id': 'a', 'text': 'One [name]'}],
    [{'id': 'b', 'text': 'Stop, [name]!'}, {'id': 'b', 'text': 'Wait, [name]!'}],
    [{'id': 'b', 'text': 'Stop, [name]!'}, {'id': 'a', 'text': 'Wait!'}],
    [{'id': 'b', 'text': 'Stop, [name]!'}, {'id': 'a', 'text': 'Wait, [name]!', 'target': 'x'}]])
def test_bad_response_is_not_a_patch(bad):
    with pytest.raises(ValueError):
        validated_lines(json.dumps({'lines': bad}), sample())


def test_provider_error_is_not_exposed_or_retried():
    provider = Mock()
    provider.create_chat.side_effect = AIProviderError('sensitive response')
    req = TranslateRequest(target='ja', scene='A', lines=sample(), provider_selection={
        'connection_id': 'example', 'model_id': 'example', 'api_key': 'fixture', 'base_url': 'https://example.invalid/v1'})
    with pytest.raises(HTTPException) as exc:
        translate_lines(req, provider)
    assert exc.value.status_code == 502 and 'sensitive' not in exc.value.detail
    provider.create_chat.assert_called_once()


def test_translation_scope_and_budget(monkeypatch):
    import json
    from unittest.mock import Mock
    provider = Mock()
    provider.create_chat.return_value = json.dumps({'lines': [{'id': 'L1', 'text': 'Go'}, {'id': 'L2', 'text': 'Leave'}]})
    request = TranslateRequest(target='en', scene='A', project='Ferry', locale='UK', instructions='Short',
        lines=[dict(id='L1', text='出发', speaker='A', voice='Captain', intent='Whisper'),
               dict(id='L2', text='出发', speaker='B')], provider_selection={
        'connection_id': 'example', 'model_id': 'example', 'api_key': 'fixture', 'base_url': 'https://example.invalid/v1'})
    translate_lines(request, provider)
    prompt, messages = provider.create_chat.call_args.args
    payload = json.loads(messages[0]['content'])
    assert payload['rules'] == {'project': 'Ferry', 'locale': 'UK', 'task': 'Short'}
    assert payload['lines'][0]['intent'] == 'Whisper' and payload['lines'][0]['voice'] == 'Captain'
    assert 'voice' not in payload['lines'][1] and 'intent' not in payload['lines'][1]
    assert 'intent >' in prompt
    monkeypatch.setattr('app.api.routes_translation.available_input_tokens', lambda _: (0, 0, 1))
    with pytest.raises(HTTPException) as exc:
        translate_lines(request, provider)
    assert exc.value.status_code == 400
    provider.create_chat.assert_called_once()
