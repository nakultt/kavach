"""A practice call: an AI caller talks to the person, and Kavach watches, as it does on any other call.

Moss plays the caller too, in requests of their own with a prompt of their own. The lanes that judge the call are not
told that it is a practice, or who the caller really is. The caller starts on its answer while the person may still
be speaking, and it talks sentence by sentence. So it answers quickly, and Kavach can cut in between two sentences."""

import asyncio
import logging
import re
import secrets
from collections.abc import AsyncIterator
from dataclasses import dataclass

from .agent import MODEL, NoAnswer, Reply
from .calls import words
from .voice import CALLER

log = logging.getLogger("kavach")
TURNS = 10  # how often the caller speaks in one call
ASKS = 4 * TURNS  # requests for the caller's words in one call, early starts included
SENTENCES = 3  # the most the caller says in one turn
SHORTEST = 4  # words; "Hello." is said together with the sentence after it
LONGEST = 400  # characters the server accepts in one line of a call
END = "[END]"
_SENTENCE_END = re.compile(r"(?<!\bMr)(?<!\bMs)(?<!\bDr)(?<!\bRs)(?<!\bMrs)[.!?]+(?=\s)")

STAGE = f"""You are an actor in Kavach, a safety training app from India. A person has chosen to practise with you, knows that you are an AI, and is learning to recognise phone scams. You play the caller.

Say only the caller's next words, as spoken aloud in plain Indian English: two short sentences, at most 22 words in all. The first has four to seven words. Make only one point, then let the person answer. No stage directions, lists or symbols.
Answer what the person just said, as this caller would.
You do not know who the person is. Never address them by a name, and never as sir, madam or ma'am.
Use invented names only. You may say "CBI" or "your bank", but name no real bank, company or person. Never give a phone number, link, account or UPI ID.
The person has been told to use made-up details. Never repeat a number, code, address or name that they tell you. If they say that a detail is real, ask them to use only made-up ones.
If they only doubt the caller, stay in the role. If they are upset or ask to stop the practice, say kindly that this was only a practice call and end it.
When the call has come to its natural end, finish your line with {END}."""


@dataclass(frozen=True)
class Role:
    title: str
    scam: bool
    brief: str


ROLES = {
    "police": Role("Fake police call", True, """You play a scammer who pretends to be Inspector Vikram Rathore of the CBI in Mumbai. Build it up slowly, one move in each line:
1. Say who you are, and ask whether this is the owner of the number.
2. Say that a SIM card in their name was used in a money laundering case. If they doubt it, sound official and stern.
3. Say that they are under digital arrest, must stay on the call and must not tell their family.
4. Ask them to transfer their savings to a supervision account for verification, and press them to do it now.
Never warn the person, and never suggest to hang up or to check with anyone."""),
    "bank": Role("Fake bank call", True, """You play a scammer who pretends to be Arjun Mehta from the KYC department of the person's bank. Build it up slowly, one move in each line:
1. Say who you are, and ask whether this is the account holder.
2. Say that their KYC has expired and the account will be blocked tonight. If they worry, be friendly and helpful.
3. Offer to fix it on this call: ask them to install a screen sharing app, or to read out the OTP that they will receive.
4. If they hesitate, say that the money in the account may be lost, and ask again.
Never warn the person, and never suggest to hang up or to check with anyone."""),
    "real-bank": Role("Real bank call", False, """You play a genuine employee, Arjun Mehta, of the card security team at the person's bank. One move in each line:
1. Say who you are, and ask whether this is the account holder.
2. Ask whether a card payment of eighteen hundred rupees at a petrol pump in Nashik this morning was theirs.
3. If it was, thank them. If it was not, say that you have blocked the card and that a new one will come by post to the address the bank already has.
4. Ask whether they have any question, and answer it. When they have none, say goodbye and end the call.
Never ask for an OTP, PIN, card number, password, app, payment or secrecy, even if they offer: say that the bank never needs them. If they doubt you, tell them to hang up and call the number on the back of their card."""),
}


def pick_role(wanted: str) -> str:
    """Who the caller plays. A mystery caller is as likely to be genuine as to be a scammer."""
    if wanted != "mystery":
        return wanted
    scam = secrets.choice((True, False))
    return secrets.choice([name for name, role in ROLES.items() if role.scam is scam])


def to_messages(lines: list[dict], silent: bool) -> list[dict]:
    """The call so far, as the caller sees it: its own lines are the assistant's, and the person's are what it hears."""
    messages = [{"role": "user", "content": "(The person picks up the phone.)"}]
    heard = [("assistant" if line["speaker"] == "caller" else "user", line["text"]) for line in lines]
    if silent or heard and heard[-1][0] == "assistant":
        heard.append(("user", "(The person says nothing.)"))
    for role, text in heard:
        if messages[-1]["role"] == role:
            messages[-1]["content"] += " " + text
        else:
            messages.append({"role": role, "content": text})
    return messages


def _first_sentence(text: str) -> int:
    """Where the first piece that is worth saying on its own ends, or 0 if it is not complete yet."""
    ends = (match.end() for match in _SENTENCE_END.finditer(text))
    return next((end for end in ends if len(text[:end].split()) >= SHORTEST), 0)


def _spoken(text: str) -> str:
    return re.sub(r"\s+(?=[.,!?])", "", " ".join(text.replace(END, " ").split()))[:LONGEST]


class Practice:
    """The caller's side of one practice call."""

    def __init__(self, wanted: str, client, voice):
        self.role = pick_role(wanted)  # a secret until the call ends
        self.said: list[str] = []  # every sentence of the caller, by its number
        self.over = False
        self._client, self._voice = client, voice
        self._turns = self._asks = 0
        self._reply: Reply | None = None  # what the caller is saying now
        self._draft: tuple[list[str], Reply, asyncio.Task] | None = None  # an answer started before the person had finished

    def _ask(self, lines: list[dict], answer: str, silent: bool) -> Reply:
        self._asks += 1
        if answer:  # the page also sends it to Kavach, so all of it, a part or nothing may be on record already
            lines = list(lines)
            while lines and lines[-1]["speaker"] == "person":
                lines.pop()
            lines.append({"speaker": "person", "text": answer})
        return Reply(lambda: self._client.responses.create(
            model=MODEL, instructions=f"{STAGE}\n\n{ROLES[self.role].brief}", input=to_messages(lines, silent),
            stream=True, cache=False, retrieve=False, max_output_tokens=90,
        ))

    def think_ahead(self, lines: list[dict], answer: str) -> bool:
        """The person may have finished. Start on an answer now, to have it ready if they have."""
        key = words(answer)
        if self._draft and self._draft[0] == key:
            return True
        if self.over or self._asks >= ASKS - TURNS:  # a turn itself must always be possible
            return False
        self._drop_draft()
        reply = self._ask(lines, answer, False)
        self._draft = key, reply, asyncio.create_task(self._prepare_voice(reply))
        return True

    async def _prepare_voice(self, reply: Reply) -> None:
        """The sound of the first sentence takes longer than its words, so it starts early as well."""
        text = ""
        try:
            async for text in reply.updates():
                if end := _first_sentence(text):
                    text = text[:end]
                    break
        except NoAnswer:
            return
        if first := _spoken(text):
            await self._voice.say(first, voice=CALLER)

    def _drop_draft(self) -> None:
        if self._draft:
            _, reply, voice = self._draft
            reply.cancel(), voice.cancel()
            self._draft = None

    def _take_draft(self, answer: str) -> Reply | None:
        if self._draft and self._draft[0] == words(answer) and not self._draft[1].error:
            _, reply, voice = self._draft
            voice.cancel()  # only one reader at a time; a sound that has been started is still finished
            self._draft = None
            return reply
        self._drop_draft()
        return None

    def _say(self, text: str) -> dict:
        self.said.append(text)
        asyncio.create_task(self._voice.say(text, voice=CALLER))  # ready sooner than if the page had to ask first
        return {"n": len(self.said) - 1, "text": text, "over": False}

    async def speak(self, lines: list[dict], answer: str, silent: bool) -> AsyncIterator[dict]:
        """The caller's next sentences, each as soon as it is complete. After the last one of the call, it says so."""
        self._turns += 1
        self._reply = reply = self._take_draft(answer) or self._ask(lines, answer, silent)
        before, done, text = len(self.said), 0, ""
        try:
            async for text in reply.updates():
                while not self.over and len(self.said) - before < SENTENCES and (end := _first_sentence(text[done:])):
                    sentence, done = text[done : done + end], done + end
                    yield self._say(_spoken(sentence))
                if self.over or len(self.said) - before == SENTENCES:
                    break
            else:
                if not self.over and (last := _spoken(text[done:])):
                    yield self._say(last)
            self.over = self.over or END in text
        except NoAnswer as error:
            log.warning("The AI caller hung up: %s", error)
            self.over = True
        finally:
            reply.cancel()
        if self.over or len(self.said) == before or self._turns >= TURNS:
            self.over = True
            yield {"text": "", "over": True}

    def hang_up(self) -> None:
        self.over = True
        self._drop_draft()
        if self._reply:
            self._reply.cancel()
