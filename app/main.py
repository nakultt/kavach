"""HTTP layer: calls, live updates, the family link and the pages."""

import asyncio
import io
import json
import logging
import os
import time
from collections import Counter
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import segno
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .agent import MODEL, Agent, is_hindi_in_english
from .calls import Call, complaint
from .family import ID, Family, Phones, is_push_address
from .knowledge import INDEX, stay_current
from .practice import READY_MADE, ROLES, Practice, pieces
from .voice import CALLER, Voice

log = logging.getLogger("kavach")
ROOT = Path(__file__).parent.parent
CALL_AGE = 3600 - 60  # seconds a call is kept, so with the sweep it is gone within an hour; it is never written to disk
# These protect the Moss credits of a public demo. Starting a call, a line, and an early start each count as one.
# Over a limit, a call that is under way is still watched by the fixed rules, and the page says so.
DAILY_REQUESTS = int(os.environ.get("KAVACH_DAILY_REQUESTS", "3000"))
VISITOR_REQUESTS = int(os.environ.get("KAVACH_VISITOR_REQUESTS", "1000"))
CALL_LINES = 300  # lines of one call that Moss checks
MOST_LINES = 2000  # lines of one call that are kept at all
SPARE = 0.4  # early starts are only a head start, so they leave this share of the limits for the lines themselves
PROXIES = int(os.environ.get("KAVACH_PROXIES", "1"))  # how many of the host's proxies add to X-Forwarded-For
USED_UP = "The demo has used its Moss credits for today."
LIVE = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}  # ask the host's proxies to pass everything on at once

calls: dict[str, Call] = {}
families: dict[str, Family] = {}
today = {"date": "", "used": Counter()}
tasks: set[asyncio.Task] = set()


def in_background(job) -> None:
    task = asyncio.create_task(job)
    tasks.add(task)
    task.add_done_callback(tasks.discard)


def practice_is_over(call: Call) -> None:
    for family in [f for f in families.values() if f.practice is call]:
        family.set_practice(None)


def forget_old_calls() -> None:
    for old in [c for c in calls.values() if time.time() - c.started >= CALL_AGE]:
        del calls[old.id]
        Agent.drop_draft(old)
        if old.practice:
            old.practice.hang_up()
            practice_is_over(old)
        if old.family and old.family.call is old:
            old.family.call = None
            old.family.publish("waiting")
    for quiet in [f for f in families.values() if not f.call and not f.practice and not f.listeners]:
        del families[quiet.id]


async def sweep() -> None:
    while True:
        await asyncio.sleep(30)
        forget_old_calls()


@asynccontextmanager
async def lifespan(app: FastAPI):
    data = Path(os.environ.get("DATA_DIR", ROOT / ".data"))
    app.state.voice = Voice(data / "voice")
    if os.environ.get("KAVACH_VOICE", "on") != "off":
        in_background(app.state.voice.prepare({CALLER: READY_MADE}))
    app.state.phones = Phones(data, os.environ.get("KAVACH_URL", "https://example.com"))
    app.state.agent = None
    if os.environ.get("MOSS_PROJECT_ID") and os.environ.get("MOSS_PROJECT_KEY"):
        app.state.agent = Agent()
        in_background(stay_current(app.state.agent.playbooks))
        await app.state.agent.warm_up()
    else:
        log.error("MOSS_PROJECT_ID and MOSS_PROJECT_KEY are not set, so calls cannot start.")
    in_background(sweep())
    yield
    for task in list(tasks):
        task.cancel()
    if app.state.agent:
        await app.state.agent.client.close()


app = FastAPI(title="Kavach", lifespan=lifespan)


@app.middleware("http")
async def safe_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"  # a family link must not leak to other sites
    if not request.url.path.startswith("/static/voice/"):
        response.headers.setdefault("Cache-Control", "no-cache")  # browsers ask whether the page has changed, and never mix two versions
    return response


class NewCall(BaseModel):
    family: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{22}$")
    practice: Literal["mystery", "police", "bank", "real-bank"] | None = None  # who the AI caller should be


class Answer(BaseModel):
    answer: str = Field(default="", max_length=2000)  # what the person said since the caller last spoke
    silent: bool = False  # they said nothing


class Line(BaseModel):
    speaker: Literal["caller", "person", "unknown"]
    text: str = Field(min_length=1, max_length=400)


class PhoneKeys(BaseModel):
    p256dh: str = Field(max_length=120)
    auth: str = Field(max_length=60)


class Phone(BaseModel):
    endpoint: str = Field(max_length=1000)
    keys: PhoneKeys


def find(call_id: str) -> Call:
    if call := calls.get(call_id):
        return call
    raise HTTPException(404, "This call has ended.")


def find_family(family_id: str) -> Family:
    if not ID.fullmatch(family_id):
        raise HTTPException(404, "This family link is not valid.")
    return families.setdefault(family_id, Family(family_id))


def linked(family: Family) -> dict:
    return {"pages": len(family.listeners), "phones": app.state.phones.count(family.id)}


def visitor(request: Request) -> str:
    """The visitor's address. Only the entries added by the host's own proxies count: a visitor can forge the rest."""
    forwarded = [part.strip() for part in request.headers.get("x-forwarded-for", "").split(",") if part.strip()]
    if len(forwarded) >= PROXIES > 0:
        return forwarded[-PROXIES]
    return request.client.host if request.client else "unknown"


def allowed(request: Request, spare: float = 0) -> bool:
    """Count one Moss request against the day's limits, if they allow it."""
    date = time.strftime("%Y-%m-%d", time.gmtime())
    if today["date"] != date:
        today.update(date=date, used=Counter())
    used, who = today["used"], visitor(request)
    if used["all"] >= DAILY_REQUESTS * (1 - spare) or used[who] >= VISITOR_REQUESTS * (1 - spare):
        return False
    used["all"] += 1
    used[who] += 1
    return True


def alert_family(call: Call):
    """What the notify_guardian tool runs: show it on open family pages and push it to linked phones."""

    async def deliver(text: str, now: dict) -> None:
        if now["pages"] or not now["phones"]:
            call.publish("delivery", pages=now["pages"], phones=0, linked=now["phones"])
        if now["phones"]:
            sent = await app.state.phones.send(call.family.id, "Possible scam call. Call them now.", text)
            call.publish("delivery", pages=now["pages"], phones=sent, linked=now["phones"])

    def alert(text: str) -> int:
        family = call.family
        if family.call is not call or family.practice:  # the family page may be on a newer call, but an alert comes first
            family.call, family.practice = call, None
            family.publish("snapshot", **call.snapshot())
        now = linked(family)
        in_background(deliver(text, now))
        return now["pages"] + now["phones"]

    return alert


def events(queue: asyncio.Queue, listeners: set, first: dict, is_open, on_close=lambda: None) -> StreamingResponse:
    async def stream():
        listeners.add(queue)
        try:
            yield f"data: {json.dumps(first)}\n\n"
            while is_open():
                try:
                    yield f"data: {json.dumps(await asyncio.wait_for(queue.get(), 15))}\n\n"
                except TimeoutError:
                    yield ": still here\n\n"
        finally:
            listeners.discard(queue)
            on_close()

    return StreamingResponse(
        stream(), media_type="text/event-stream", headers=LIVE
    )


@app.post("/api/calls")
async def start_call(request: Request, new: NewCall | None = None):
    if not app.state.agent:
        raise HTTPException(503, "Kavach has no Moss key yet. Add MOSS_PROJECT_ID and MOSS_PROJECT_KEY and restart it.")
    if not allowed(request):
        raise HTTPException(429, f"{USED_UP} Please try again tomorrow.")
    in_background(app.state.agent.warm_up())  # an idle connection made some first lines twice as slow
    call = Call()
    calls[call.id] = call
    if new and new.practice:
        call.practice = Practice(new.practice, app.state.agent.client, app.state.voice)
        if new.family:  # call.family stays empty: a made-up scam must not frighten a real family
            find_family(new.family).set_practice(call)
    elif new and new.family:
        call.family = find_family(new.family)
        call.family.call, call.family.practice = call, None
        call.on_alert = alert_family(call)
        call.family.publish("snapshot", **call.snapshot())
    return call.snapshot()


@app.get("/api/calls/{call_id}")
async def read_call(call_id: str):
    return find(call_id).snapshot()


def open_call(call_id: str, line: Line) -> Call:
    call = find(call_id)
    if not line.text.strip():
        raise HTTPException(422, "The line is empty.")
    if len(call.lines) >= MOST_LINES:
        raise HTTPException(429, "This call is too long for the demo. Start a new one.")
    return call


@app.post("/api/calls/{call_id}/lines")
async def add_line(call_id: str, line: Line, request: Request):
    call = open_call(call_id, line)
    limit = None
    if len(call.lines) >= CALL_LINES:
        limit = "This call has reached the demo's length limit."
    elif not allowed(request):
        limit = USED_UP
    return await app.state.agent.hear(call, line.speaker, line.text.strip(), limit)


@app.post("/api/calls/{call_id}/draft", status_code=202)
async def draft_line(call_id: str, line: Line, request: Request):
    """A line that is still being spoken or typed. Kavach starts on it, so the answer is ready when it ends."""
    call = open_call(call_id, line)
    ready = len(call.lines) < CALL_LINES and allowed(request, spare=SPARE)
    return {"started": ready and app.state.agent.start_early(call, line.speaker, line.text.strip())}


@app.post("/api/calls/{call_id}/release")
async def release(call_id: str, by: Literal["guardian", "person"] = "person"):
    call = find(call_id)
    call.paused = False
    call.publish("released", by=by)
    return {"paused": False}


@app.get("/api/calls/{call_id}/advice/{n}/voice")
async def say_advice(call_id: str, n: int):
    """The advice given on line n, spoken by Kokoro. Only Kavach's own words: this never reads out text from a visitor.
    An empty answer means that the browser's voice should say it."""
    text = next((a["text"] for a in find(call_id).advice if a["n"] == n), None)
    if text is None:
        raise HTTPException(404, "There is no advice on this line.")
    sound = await app.state.voice.say(text, is_hindi_in_english(text))
    return Response(sound, media_type="audio/wav") if sound else Response(status_code=204)


@app.get("/api/calls/{call_id}/complaint", response_class=PlainTextResponse)
async def read_complaint(call_id: str):
    return complaint(find(call_id))


def find_practice(call_id: str) -> Call:
    call = find(call_id)
    if not call.practice:
        raise HTTPException(404, "This is not a practice call.")
    return call


@app.post("/api/calls/{call_id}/practice/draft")
async def answer_so_far(call_id: str, said: Answer, request: Request):
    """The person may have finished. The AI caller starts on its answer. The reply comes when its voice can start,
    and until then the page goes on listening."""
    call = find_practice(call_id)
    started = allowed(request, spare=SPARE) and call.practice.think_ahead(call.lines, said.answer)
    if started:
        await call.practice.prepared()
    return {"started": started}


@app.post("/api/calls/{call_id}/practice/turn")
async def next_turn(call_id: str, said: Answer, request: Request):
    """What the AI caller says next, one sentence on each line, as they are written. The page plays each sentence
    and then sends it to /lines, like a line of any other call."""
    call = find_practice(call_id)
    if call.practice.over:
        raise HTTPException(409, "The caller has hung up.")
    if not allowed(request):
        raise HTTPException(429, USED_UP)

    async def sentences():
        async for sentence in call.practice.speak(call.lines, said.answer, said.silent):
            yield json.dumps(sentence) + "\n"

    return StreamingResponse(sentences(), media_type="application/x-ndjson", headers=LIVE)


@app.get("/api/calls/{call_id}/practice/voice/{n}")
async def say_sentence(call_id: str, n: int, part: int = 0):
    """One part of sentence n of the AI caller as sound. An empty answer means that the browser's voice should say it."""
    said = find_practice(call_id).practice.said
    parts = pieces(said[n]) if 0 <= n < len(said) else []
    if not 0 <= part < len(parts):
        raise HTTPException(404, "The caller has not said this.")
    sound = await app.state.voice.say(parts[part], voice=CALLER)
    return Response(sound, media_type="audio/wav") if sound else Response(status_code=204)


@app.post("/api/calls/{call_id}/practice/end")
async def end_practice(call_id: str):
    """Somebody has hung up. Now the page may know who was calling."""
    call = find_practice(call_id)
    call.practice.hang_up()
    practice_is_over(call)
    role = ROLES[call.practice.role]
    return {"title": role.title, "scam": role.scam, "level": call.level, "stopped_at": call.stopped_at,
            "stopped_by": call.lines[call.stopped_at - 1]["text"] if call.stopped_at else None,
            "lines": sum(line["speaker"] == "caller" for line in call.lines), "unchecked": call.unchecked}


@app.get("/api/calls/{call_id}/events")
async def call_events(call_id: str):
    call = find(call_id)
    return events(asyncio.Queue(), call.listeners, {"type": "snapshot", **call.snapshot()}, lambda: call.id in calls)


@app.get("/api/family/{family_id}")
async def read_family(family_id: str):
    return linked(find_family(family_id))


@app.get("/api/family/{family_id}/events")
async def family_events(family_id: str):
    family = find_family(family_id)
    return events(asyncio.Queue(), family.listeners, family.showing(), lambda: families.get(family.id) is family)


@app.post("/api/family/{family_id}/phone")
async def link_phone(family_id: str, phone: Phone, request: Request):
    """Link a phone, or confirm that it is still linked."""
    family = find_family(family_id)
    if not is_push_address(phone.endpoint):
        raise HTTPException(422, "This browser's alert service is not supported.")
    if not allowed(request):
        raise HTTPException(429, "Too many requests from here today. Please try again tomorrow.")
    try:
        if not await app.state.phones.link(family.id, phone.model_dump()):
            raise HTTPException(502, "The test alert could not be sent to this phone.")
    except ValueError as full:
        raise HTTPException(409, str(full)) from None
    return linked(family)


@app.delete("/api/family/{family_id}/phone")
async def unlink_phone(family_id: str, endpoint: str):
    family = find_family(family_id)
    app.state.phones.remove(family.id, endpoint)
    return linked(family)


@app.get("/api/family/{family_id}/qr.svg")
async def family_qr(family_id: str, request: Request):
    family = find_family(family_id)
    image = io.BytesIO()
    segno.make(f"{str(request.base_url).rstrip('/')}/family/{family.id}", error="m").save(
        image, kind="svg", scale=4, border=2, dark="#10242b", light="#ffffff"
    )
    return Response(image.getvalue(), media_type="image/svg+xml")


@app.get("/api/visitor")
async def read_visitor(request: Request):
    """Your own address as Kavach sees it. If it shows the host's address instead, raise KAVACH_PROXIES."""
    return {"address": visitor(request)}


@app.get("/api/push-key")
async def push_key():
    return {"key": app.state.phones.public_key}


@app.get("/api/scenarios")
async def scenarios():
    return json.loads((ROOT / "data" / "scenarios.json").read_text(encoding="utf-8"))


@app.get("/api/latency")
async def latency():
    """Time to first token of every voice request since the server started, as the server measured it."""
    timings = app.state.agent.timings if app.state.agent else []
    values = sorted(t["ttft_ms"] for t in timings if t["ttft_ms"] is not None)
    pick = lambda p: values[max(0, -(-len(values) * p // 100) - 1)] if values else None
    return {"model": MODEL, "requests": len(values), "p50_ms": pick(50), "p95_ms": pick(95),
            "under_100ms": sum(v < 100 for v in values), "under_200ms": sum(v < 200 for v in values)}


@app.get("/api/knowledge")
async def knowledge():
    """How many playbooks Kavach uses, and how many of them it has read from its Moss index."""
    playbooks = app.state.agent.playbooks if app.state.agent else None
    return {"playbooks": len(playbooks.by_id) if playbooks else 0, "index": INDEX, "in_index": playbooks.in_index if playbooks else None}


app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")


@app.get("/")
async def home():
    return FileResponse(ROOT / "static" / "index.html")


@app.get("/family/{family_id}")
async def family_page(family_id: str):
    find_family(family_id)
    return FileResponse(ROOT / "static" / "family.html")


@app.get("/sw.js")
async def service_worker():
    """Served from the root so that it may show alerts for the whole site."""
    return FileResponse(ROOT / "static" / "sw.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"})
