"""State of one protected call, and the tools the action lane can use on it."""

import asyncio
import re
import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

IST = timezone(timedelta(hours=5, minutes=30))
LEVELS = ("SAFE", "WATCH", "STOP")
MAX_QUESTIONS = 2
# \w alone would cut Hindi, Tamil and other Indian words at their vowel signs. U+0964 and U+0965 are full stops.
WORD = re.compile(r"[\w\u0900-\u0963\u0966-\u0dff\u200c\u200d]+")
SPEAKERS = {"caller": "CALLER", "person": "PERSON", "unknown": "VOICE"}  # unknown: one microphone hears both


@dataclass
class Call:
    id: str = field(default_factory=lambda: secrets.token_urlsafe(9))
    started: float = field(default_factory=time.time)
    level: str = "SAFE"
    paused: bool = False
    lines: list[dict] = field(default_factory=list)
    evidence: list[dict] = field(default_factory=list)
    alerts: list[dict] = field(default_factory=list)
    questions: list[str] = field(default_factory=list)
    advice: list[dict] = field(default_factory=list)
    scam: dict | None = None  # name and official source of the scam this looks like
    named: list[str] = field(default_factory=list)  # the playbook chosen on each STOP line
    draft: tuple | None = None  # a verdict started before its line was finished
    offline: str | None = None  # why Moss cannot check this call at the moment
    unchecked: int = 0  # lines that only the fixed rules have seen
    voice_items: list = field(default_factory=list)
    loaded: str = ""  # what the next line starts with, if it has been loaded into Moss's cache
    action_items: list = field(default_factory=list)
    voice_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    action_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    listeners: set = field(default_factory=set)  # open pages of the person on the call
    family: object = None  # the family.Family this call belongs to
    on_alert: Callable[[str], int] | None = None  # sends an alert, returns how many screens and phones it is meant for
    stopped_at: int | None = None  # the line, counted from 1, that made this call a scam
    practice: object = None  # the practice.Practice with the AI caller, if this is a practice call

    def publish(self, event: str, /, **data) -> None:
        queues = set(self.listeners)
        if self.family and self.family.call is self:
            queues |= self.family.listeners
        for queue in queues:
            queue.put_nowait({"type": event, **data})

    def raise_level(self, level: str, line: int | None = None) -> None:
        """The level only goes up. A caller cannot talk it back down.
        `line`, counted from 1, is the one that was judged. Others may have been spoken since."""
        if LEVELS.index(level) > LEVELS.index(self.level):
            self.level = level
            if level == "STOP":
                self.stopped_at = line or len(self.lines)
            self.publish("level", level=level)

    def snapshot(self) -> dict:
        keys = ("id", "level", "paused", "lines", "evidence", "alerts", "questions", "advice", "scam", "offline")
        return {**{k: getattr(self, k) for k in keys}, "practice": bool(self.practice)}


def words(text: str) -> list[str]:
    return WORD.findall(text.lower())


def was_said(call: Call, value: str) -> bool:
    """True if `value` was really spoken: all its words in one line, or as a phrase that runs across lines.
    Keeps invented details out of a complaint."""
    wanted = words(value)
    if not wanted:
        return False
    if any(set(wanted) <= set(words(line["text"])) for line in call.lines):
        return True
    spoken = [word for line in call.lines for word in words(line["text"])]
    return any(spoken[i : i + len(wanted)] == wanted for i in range(len(spoken) - len(wanted) + 1))


def run_tool(call: Call, name: str, args: dict) -> str:
    """Run one tool call. Returns the result the model sees."""
    if name == "save_evidence":
        kind, value = str(args.get("kind", "")), str(args.get("value", "")).strip()
        if len(words(value)) > 8:
            return "Rejected: save only the detail, not the sentence."
        if not was_said(call, value):
            return "Rejected: those words are not in the transcript."
        if any(set(words(value)) <= set(words(e["value"])) for e in call.evidence):
            return "Already saved."
        item = {"kind": kind, "value": value, "at": time.time()}
        call.evidence.append(item)
        call.publish("evidence", **item)
        return "Saved."

    if name == "ask_caller":
        question = str(args.get("question", "")).strip()
        if not question:
            return "Rejected: empty question."
        if len(call.questions) >= MAX_QUESTIONS:
            return "Rejected: enough questions for one call."
        call.questions.append(question)
        call.publish("question", text=question)
        return "Shown to PERSON."

    if name in ("notify_guardian", "pause_payment") and call.level != "STOP":
        return "Rejected: only allowed once the status is STOP."

    if name == "notify_guardian":
        if call.alerts:
            return "Already notified."
        item = {"text": str(args.get("message", "")).strip().replace("PERSON", "your family member") or "A scam call is in progress. Call now.", "at": time.time()}
        call.alerts.append(item)
        call.publish("guardian", **item)
        reached = call.on_alert(item["text"]) if call.on_alert else 0
        return "Sent to the family member." if reached else "No family phone is linked, so nobody was reached."

    if name == "pause_payment":
        if call.paused:
            return "Already paused."
        call.paused = True
        call.publish("paused", reason=str(args.get("reason", "")).strip())
        return "The pause screen is showing."

    return f"Unknown tool: {name}"


EXAMPLE = "EXAMPLE FROM A PRACTICE CALL WITH AN AI. THIS IS NOT A REAL COMPLAINT. DO NOT SEND IT."


def complaint(call: Call) -> str:
    """A draft for the 1930 helpline or cybercrime.gov.in. Built from the record, not written by a model.
    One from a practice call shows what a real one looks like, and says at both ends that it is only an example."""
    clock = lambda t: datetime.fromtimestamp(t, IST).strftime("%H:%M:%S")
    out = [
        "DRAFT COMPLAINT: SUSPECTED FRAUD CALL",
        f"Date: {datetime.fromtimestamp(call.started, IST).strftime('%d %b %Y')}   Call started: {clock(call.started)} IST",
        "",
        *([f"Looks like: {call.scam['name']}", ""] if call.scam else []),
        "Details stated by the caller",
    ]
    out += [f"  {e['kind'].replace('_', ' ')}: {e['value']}" for e in call.evidence] or ["  None recorded"]
    out += ["", "Transcript (automatic, may contain errors)"]
    out += [f"  {clock(l['at'])}  {SPEAKERS[l['speaker']]}: {l['text']}" for l in call.lines]
    out += [
        "",
        "Next steps",
        "  1. If money was sent, call 1930 now and tell your bank.",
        "  2. File this at https://cybercrime.gov.in and attach screenshots.",
        "  Kavach has not filed anything for you. Check every detail first.",
    ]
    return "\n".join([EXAMPLE, "", *out, "", EXAMPLE] if call.practice else out)
