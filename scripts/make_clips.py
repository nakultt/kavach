"""Make the ready-made clips in static/voice: the sample calls, and the opening warning for each kind of scam.

    python scripts/make_clips.py      needs ffmpeg; run it again after changing data/scenarios.json or a scam's name

It makes only the clips whose text is new or has changed. Delete a clip to have it made again."""

import asyncio
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT))

from app.voice import CALLER, ENGLISH, FILES, HINDI, Voice  # noqa: E402

OUT = ROOT / "static" / "voice"
# More Indian voices for the people on the sample calls. Only this script needs them.
CAST = {
    "voices/hm_psi.bin": "644daf88ba8aeb7bd08950bbdcd4453bb280864e49dc4df93fabc6be32e03f37",
    "voices/hf_beta.bin": "cd83ae0bb9b2e4e4fb92b4973bd8d1822ca0036d3c498bf4fc89aa8e33917cc7",
}
SPEAKERS = {
    "digital-arrest": {"caller": CALLER, "person": "hf_beta"},
    "kyc-remote": {"caller": CALLER, "person": "hm_psi"},
    "real-bank": {"caller": "hf_beta", "person": "hm_psi"},
}


def opening(name: str | None) -> str:
    kind = f"{'an' if name[0].lower() in 'aeio' else 'a'} {name}" if name else "a scam"
    return f"Stop. This sounds like {kind}. Hang up now, and call your family."


def wanted() -> dict[str, tuple[str, str, str]]:
    """Every clip: its name, and the text, voice and language to make it with."""
    read = lambda file: json.loads((ROOT / "data" / file).read_text(encoding="utf-8"))
    clips = {"stop": (opening(None), ENGLISH, "en-us"),
             "stop-hi": ("रुकिए। यह धोखा है। अभी फ़ोन काट दीजिए, और अपने परिवार को फ़ोन कीजिए।", HINDI, "hi")}
    clips |= {f"stop-{p['id']}": (opening(p["name"]), ENGLISH, "en-us") for p in read("playbooks.json") if "name" in p}
    for call in read("scenarios.json"):
        for n, (speaker, text) in enumerate(call["lines"]):
            clips[f"{call['id']}-{n}"] = (text, SPEAKERS[call["id"]][speaker], "en-gb")
    return clips


async def main():
    voice = Voice(ROOT / ".data" / "voice-cast", FILES | CAST)
    await voice.prepare()
    if not voice.engine:
        sys.exit("Kokoro could not be loaded; see the message above.")
    OUT.mkdir(exist_ok=True)
    clips, listed = wanted(), OUT / "clips.json"
    before = json.loads(listed.read_text(encoding="utf-8")) if listed.exists() else {}
    missing = [name for name in clips if before.get(name) != clips[name][0] or not (OUT / f"{name}.mp3").exists()]
    for name in missing:
        text, who, language = clips[name]
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", "-", "-af", "loudnorm=I=-16:TP=-1.5", "-ar", "24000",
                        "-b:a", "48k", str(OUT / f"{name}.mp3")], input=voice.make(text, who, language), check=True)
    listed.write_text(json.dumps({n: c[0] for n, c in clips.items()}, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{len(missing)} clips made, {len(clips)} in {OUT}")


if __name__ == "__main__":
    asyncio.run(main())
