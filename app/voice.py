"""Kavach's own voice: Kokoro, a small open model that runs inside this server.

A sentence takes Kokoro about a second, which is too long for a warning. So the opening warning for each kind of
scam is a ready-made clip in static/voice, and Kokoro prepares the advice for this very call while that clip plays.
Without the model, the clips still play and the browser's own voice reads the rest."""

import asyncio
import hashlib
import io
import logging
import os
import re
import wave
from collections import OrderedDict
from collections.abc import Iterable
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path

import httpx

log = logging.getLogger("kavach")
SOURCE = "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231/"
MODEL = "onnx/model_quantized.onnx"
ENGLISH, HINDI = "af_heart", "hf_alpha"
CALLER = "hm_omega"  # the AI caller of every practice call, genuine or not, so that the voice gives nothing away
FILES = {  # fixed versions, so that a changed file is never run
    MODEL: "fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478",
    f"voices/{ENGLISH}.bin": "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
    f"voices/{HINDI}.bin": "040be6a4425411cc01fda5fd06693c76bfa78572632852bc8cda9c99232ffb56",
    f"voices/{CALLER}.bin": "b02d9222d9ed00ce26b302173a862c2c93f96cc40b5c422b8d14910b9ff34137",
}
KEEP = 64  # finished sentences kept in memory
_DEVANAGARI = re.compile(r"[\u0900-\u097f]")
_OTHER_SCRIPT = re.compile(r"[\u0980-\u0dff]")  # Tamil, Telugu, Bengali and others, which Kokoro cannot speak
_LETTERS = re.compile(r"\b(?:OTP|UPI|KYC|CBI|RBI|CVV|FIR|SMS|TRAI|SEBI)\b")
_NUMBER = re.compile(r"\b\d{4,}\b")


def spoken(text: str) -> str:
    """Write a sentence the way it should be said: 1930 is 'one nine three zero', not a year."""
    text = re.sub(r"(?<=\w)@(?=\w)", " at ", text)
    text = re.sub(r"(?<=[a-z])\.(?=[a-z])", " dot ", text)
    text = re.sub(r"\bAnyDesk\b", "Any Desk", text)
    text = _LETTERS.sub(lambda m: {"TRAI": "Try", "SEBI": "Sebi"}.get(m[0], " ".join(m[0])), text)
    return _NUMBER.sub(lambda m: " ".join(m[0]), text)


def pick(text: str, hindi_in_english: bool = False) -> tuple[str, str] | None:
    """The Kokoro voice and language for a sentence, or None if Kokoro cannot say it properly."""
    if hindi_in_english or _OTHER_SCRIPT.search(text):
        return None
    return (HINDI, "hi") if _DEVANAGARI.search(text) else (ENGLISH, "en-us")


def to_wav(audio, rate: int) -> bytes:
    loudest = max(1.0, float(abs(audio).max()))
    out = io.BytesIO()
    with wave.open(out, "wb") as file:
        file.setnchannels(1), file.setsampwidth(2), file.setframerate(rate)
        file.writeframes((audio / loudest * 32767).astype("<i2").tobytes())
    return out.getvalue()


class Voice:
    def __init__(self, folder: Path, files: dict[str, str] = FILES):
        self.folder, self.files, self.engine = folder, files, None
        self._thread = ThreadPoolExecutor(1)  # one sentence at a time, so that speech never crowds out the calls
        self._done: OrderedDict[tuple, tuple[Future, asyncio.Future]] = OrderedDict()  # the job in the thread, and its sound
        self._kept: dict[tuple, bytes] = {}

    async def prepare(self, often: dict[str, Iterable[str]] = {}) -> None:
        """Fetch the model once, load it and say one word, so that the first real sentence is not the slow one.
        `often`: what each voice says so often that its sound is made now and kept."""
        try:
            async with httpx.AsyncClient(follow_redirects=True, timeout=60) as web:
                for name, wanted in self.files.items():
                    await self._fetch(web, name, wanted)
            loop = asyncio.get_running_loop()
            self.engine = await loop.run_in_executor(self._thread, self._load)
            log.info("Kokoro is ready.")
            for voice, texts in often.items():
                for text in texts:
                    if sound := await self.say(text, voice=voice):
                        self._kept[self._key(text, voice)] = sound
        except Exception as error:  # whatever is wrong with the voice, the calls must go on
            log.warning("Kokoro is not available, so the browser's voice is used: %s: %s", type(error).__name__, error)

    async def _fetch(self, web: httpx.AsyncClient, name: str, wanted: str) -> None:
        target = self.folder / Path(name).name
        if target.exists():
            return
        self.folder.mkdir(parents=True, exist_ok=True)
        part, seen = target.with_suffix(".part"), hashlib.sha256()
        async with web.stream("GET", SOURCE + name) as reply:
            reply.raise_for_status()
            with part.open("wb") as file:
                async for chunk in reply.aiter_bytes(1 << 20):
                    seen.update(chunk)
                    file.write(chunk)
        if seen.hexdigest() != wanted:
            part.unlink()
            raise ValueError(f"{name} is not the expected file")
        part.replace(target)

    def _load(self):
        import numpy as np
        import onnxruntime
        from kokoro_onnx import Kokoro

        voices = self.folder / "voices.npz"
        np.savez(voices, **{p.stem: np.fromfile(p, np.float32).reshape(-1, 1, 256) for p in self.folder.glob("*.bin")})
        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = max(1, min(6, (os.cpu_count() or 2) // 2))
        session = onnxruntime.InferenceSession(str(self.folder / Path(MODEL).name), options, providers=["CPUExecutionProvider"])
        engine = Kokoro.from_session(session, str(voices))
        engine.create("Ready.", voice=ENGLISH)
        return engine

    @staticmethod
    def _key(text: str, voice: str) -> tuple:
        return text, voice, "en-gb"

    def make(self, text: str, voice: str, language: str) -> bytes:
        return to_wav(*self.engine.create(spoken(text), voice=voice, lang=language))

    async def say(self, text: str, hindi_in_english: bool = False, voice: str | None = None) -> bytes | None:
        """The sentence as a WAV file, or None if the browser's voice should say it.
        Kavach speaks unless another `voice` is named. The others are Indian voices, which sound best as British English."""
        chosen = (voice, "en-gb") if voice else pick(text, hindi_in_english)
        if not self.engine or not chosen:
            return None
        key = (text, *chosen)
        if key in self._kept:
            return self._kept[key]
        if key not in self._done:
            job = self._thread.submit(self.make, text, *chosen)
            self._done[key] = job, asyncio.wrap_future(job)
            while len(self._done) > KEEP:
                self._done.popitem(last=False)
        try:
            return await asyncio.shield(self._done[key][1])
        except Exception as error:
            self._done.pop(key, None)
            log.warning("Kokoro could not say a sentence: %s", type(error).__name__)
            return None

    def drop(self, text: str, voice: str) -> None:
        """Nobody needs this sound any more. If it is being made already, it is finished."""
        key = self._key(text, voice)
        if key in self._done and self._done[key][0].cancel():
            del self._done[key]
