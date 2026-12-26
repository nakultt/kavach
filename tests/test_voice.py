"""Kavach's voice: what Kokoro may say, what happens without it, and that the ready-made clips are up to date."""

import asyncio
import hashlib
import importlib.util
import json
import threading
import wave
from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app import main
from app.voice import CALLER, ENGLISH, FILES, HINDI, KEEP, Voice, pick, spoken

ROOT = Path(__file__).parent.parent
CLIPS = ROOT / "static" / "voice"


class Engine:
    """Says every sentence as a tenth of a second of sound."""

    def __init__(self, broken=False):
        self.said, self.broken = [], broken

    def create(self, text, voice, lang):
        self.said.append((text, voice, lang))
        if self.broken:
            raise ValueError("no phonemes")
        return np.full(2400, 1.5, np.float32), 24000


def voice_with(tmp_path, **options):
    voice = Voice(tmp_path)
    voice.engine = Engine(**options)
    return voice


@pytest.mark.parametrize("written, said", [
    ("Call 1930 now.", "Call 1 9 3 0 now."),
    ("Report it at cybercrime.gov.in.", "Report it at cybercrime dot gov dot in."),
    ("Do not read the OTP.", "Do not read the O T P."),
    ("Pay 500 rupees.", "Pay 500 rupees."),
])
def test_numbers_and_addresses_are_said_properly(written, said):
    assert spoken(written) == said


@pytest.mark.parametrize("text, hinglish, chosen", [
    ("Hang up now.", False, (ENGLISH, "en-us")),
    ("फ़ोन काट दीजिए।", False, (HINDI, "hi")),
    ("Call kaat dijiye.", True, None),
    ("அழைப்பைத் துண்டியுங்கள்.", False, None),
])
def test_kokoro_only_says_what_it_can_pronounce(text, hinglish, chosen):
    assert pick(text, hinglish) == chosen


async def test_a_sentence_becomes_a_clean_wav_and_is_made_once(tmp_path):
    voice = voice_with(tmp_path)
    first, second = await asyncio.gather(voice.say("Hang up."), voice.say("Hang up."))
    with wave.open(BytesIO(first)) as file:
        assert file.getframerate() == 24000 and file.getnframes() == 2400
        assert np.frombuffer(file.readframes(1), "<i2")[0] == 32767  # too loud is made softer, not cut into noise
    assert first == second and len(voice.engine.said) == 1


async def test_the_ai_caller_does_not_sound_like_kavach(tmp_path):
    voice = voice_with(tmp_path)
    await voice.say("Hello.", voice=CALLER)
    await voice.say("Hello.")
    assert [who for _, who, _ in voice.engine.said] == ["hm_omega", "af_heart"]
    assert f"voices/{CALLER}.bin" in FILES  # so that the server fetches it


async def test_without_kokoro_the_browser_speaks(tmp_path):
    assert await Voice(tmp_path).say("Hang up.") is None
    assert await voice_with(tmp_path, broken=True).say("Hang up.") is None


async def test_a_changed_model_file_is_never_used(tmp_path):
    class Web:
        def stream(self, *_):
            return self

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            pass

        def raise_for_status(self):
            pass

        async def aiter_bytes(self, _):
            yield b"model"

    voice = Voice(tmp_path)
    with pytest.raises(ValueError):
        await voice._fetch(Web(), "onnx/a.onnx", hashlib.sha256(b"other").hexdigest())
    assert not list(tmp_path.iterdir())
    await voice._fetch(Web(), "onnx/a.onnx", hashlib.sha256(b"model").hexdigest())
    assert (tmp_path / "a.onnx").read_bytes() == b"model"


def test_only_advice_from_the_call_is_spoken(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    with TestClient(main.app) as web:
        call = main.Call(advice=[{"n": 2, "level": "STOP", "text": "Hang up now."}])
        main.calls[call.id] = call
        address = f"/api/calls/{call.id}/advice/{{}}/voice"
        assert web.get(address.format(2)).status_code == 204  # no Kokoro here, so the browser speaks
        main.app.state.voice.engine = Engine()
        sound = web.get(address.format(2))
        assert sound.headers["content-type"] == "audio/wav" and sound.content[:4] == b"RIFF"
        assert web.get(address.format(1)).status_code == 404
        del main.calls[call.id]


def test_the_clips_match_the_samples_and_the_scam_names():
    spec = importlib.util.spec_from_file_location("make_clips", ROOT / "scripts" / "make_clips.py")
    maker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(maker)
    made = json.loads((CLIPS / "clips.json").read_text(encoding="utf-8"))
    assert made == {name: text for name, (text, *_) in maker.wanted().items()}, "Run scripts/make_clips.py"
    assert all((CLIPS / f"{name}.mp3").stat().st_size > 2000 for name in made)


async def test_the_openers_are_ready_from_the_start_and_stay_ready(tmp_path, monkeypatch):
    voice, engine = Voice(tmp_path, files={}), Engine()
    monkeypatch.setattr(voice, "_load", lambda: engine)
    await voice.prepare({CALLER: ["Listen,"]})
    made = len(engine.said)
    for n in range(KEEP + 5):
        await voice.say(f"Sentence number {n}.")
    assert await voice.say("Listen,", voice=CALLER) and len(engine.said) == made + KEEP + 5  # not made again


async def test_a_sound_that_nobody_needs_is_not_made(tmp_path):
    voice, go = voice_with(tmp_path), threading.Event()
    make = voice.engine.create
    voice.engine.create = lambda *words, **options: go.wait(2) and make(*words, **options)
    sounds = [asyncio.create_task(voice.say(text, voice=CALLER)) for text in ("One.", "Two.", "Three.")]
    await asyncio.sleep(0.05)
    for text in ("One.", "Two."):
        voice.drop(text, CALLER)  # the first is being made already
    go.set()
    assert await sounds[0] and await sounds[2] and sounds[1].cancelled()
    assert [text for text, *_ in voice.engine.said] == ["One.", "Three."]
    voice.drop("Never said.", CALLER)
