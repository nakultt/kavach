"""A practice call: an AI caller talks to the person, and Kavach watches, as it does on any other call.

Moss plays the caller too, in requests of their own with a prompt of their own. The lanes that judge the call are not
told that it is a practice, or who the caller really is. The caller starts on its answer while the person may still
be speaking, and it talks sentence by sentence. So it answers quickly, and Kavach can cut in between two sentences."""

import asyncio
import logging
import re
import secrets
from collections.abc import AsyncIterator
from dataclasses import dataclass, field

from .agent import MODEL, NoAnswer, Reply
from .calls import words
from .voice import CALLER

log = logging.getLogger("kavach")
TURNS = 10  # how often the caller speaks in one call
MOVES = 4  # steps in each story below. The caller makes one in each turn, so that it does not get stuck on a question
ASKS = 4 * TURNS  # requests for the caller's words in one call, early starts included
SENTENCES = 3  # the most the caller says in one turn
RECENT = 40  # lines of the call that the caller gets to see, so that a very long one does not become expensive
SHORTEST = 4  # words; "Hello." is said together with the sentence after it
LONGEST = 400  # characters the server accepts in one line of a call
# Kokoro needs about 0.4 seconds for three words and 1 second for twelve. So the caller begins with a word whose sound is
# made when the server starts, and the rest is made while that word is heard.
OPENERS = ("Hello", "Yes", "No", "Okay", "Right", "Listen", "Look", "I see", "Of course", "Thank you", "All right", "Please")
READY_MADE = (*(f"{opener}," for opener in OPENERS), "I am an AI that plays this caller.", "This was only a practice call.")
LONG = 8  # words; a longer sentence is spoken in two parts, cut where people pause anyway
_OPENER = re.compile(rf"({'|'.join(OPENERS)}),|(Hello|Okay|Of course|Thank you|All right|Please)(?= [a-z])")  # some also work without a comma
_PAUSE_BEFORE = re.compile("and|but|or|so|because|if|when|while|until|from|for|with|without|about|in|on|at|by|of|was|were|is|are|has|have|will|must|that|which|who")
END = "[END]"
_LEFT_THE_ROLE = re.compile(r"\bthis (?:was|is) only a practice\b", re.I)  # the call ends here, even if the mark is forgotten
_SENTENCE_END = re.compile(r"(?<!\bMr)(?<!\bMs)(?<!\bDr)(?<!\bRs)(?<!\bMrs)[.!?]+(?=\s)")
_DIGITS = {word: str(n) for n, word in enumerate("zero one two three four five six seven eight nine".split())}
_DIGIT = rf"(?:\d|\b(?:{'|'.join(_DIGITS)})\b)"
_NUMBER = re.compile(rf"(₹\s*|\bRs\.?\s*)?({_DIGIT}(?:[\s,.-]*{_DIGIT}){{3,}})(\s*(?:rupees|hundred|thousand|lakh|crore)\b)?", re.I)

STAGE = f"""You are an actor in Kavach, a safety training app from India. A person has chosen to practise with you, knows that you are an AI, and is learning to recognise phone scams. You play the caller.

Say only the caller's next words, as spoken aloud in plain Indian English: two short sentences, at most 22 words in all. Begin with one of these openers and a comma, whichever fits what the person said: {', '.join(OPENERS)}. Do not use the same opener twice in a row. The first sentence has four to nine words. Make only one point, then let the person answer. No stage directions, lists or symbols.
Answer what the person just said, as this caller would. Never say the same thing twice: if they do not answer a question, go on to your next point.
You do not know who the person is. Never address them by a name, and never as sir, madam or ma'am.
Use invented names only. You may say "CBI" or "your bank", but name no real bank, company or person. Never give a phone number, link, account or UPI ID.
The person has been told to use made-up details. Never repeat a number, code, address or name that they tell you. If they say that a detail is real, ask them to use only made-up ones.
If they ask whether you are a real person or an AI, say "I am an AI that plays this caller." and go on.
If they only doubt the caller, stay in the role. But if they say that they are scared, upset or unwell, or ask to stop, leave the role at once: say kindly "This was only a practice call." and end it.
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
    if silent:
        heard.append(("user", "(The person says nothing. Ask whether they can still hear you.)"))
    elif heard and heard[-1][0] == "assistant":
        heard.append(("user", "(The person says nothing.)"))
    for role, text in heard[-RECENT:]:
        if messages[-1]["role"] == role:
            messages[-1]["content"] += " " + text
        else:
            messages.append({"role": role, "content": text})
    return messages


def _first_sentence(text: str) -> int:
    """Where the first piece that is worth saying on its own ends, or 0 if it is not complete yet."""
    ends = (match.end() for match in _SENTENCE_END.finditer(text))
    return next((end for end in ends if len(text[:end].split()) >= SHORTEST), 0)


def _ready_made(opener: re.Match) -> str:
    return f"{opener[1] or opener[2]},"


def pieces(sentence: str) -> list[str]:
    """The parts in which a sentence is spoken, so that its sound can start long before all of it is made."""
    opener = _OPENER.match(sentence)
    parts, rest = ([_ready_made(opener)], sentence[opener.end():].split()) if opener else ([], sentence.split())
    if len(rest) > LONG:
        places = [n for n in range(3, min(10, len(rest) - 1)) if rest[n - 1].endswith(",") or _PAUSE_BEFORE.fullmatch(rest[n])]
        if places:
            place = max((n for n in places if n <= 6), default=places[0])
            parts, rest = [*parts, " ".join(rest[:place]).rstrip(",") + ","], rest[place:]  # with a comma, the voice does not drop as at the end
    return [*parts, " ".join(rest)] if rest else parts


def _digits(text: str) -> str:
    """Only the digits, also those that are written as words."""
    return re.sub(r"\D", "", re.sub(_DIGIT, lambda m: _DIGITS.get(m[0].lower(), m[0]), text, flags=re.I))


def _spoken(text: str) -> str:
    return re.sub(r"\s+(?=[.,!?])", "", " ".join(text.replace(END, " ").split()))[:LONGEST]


@dataclass(eq=False)
class Draft:
    """An answer that was started before the person had finished."""
    heard: list[str]
    reply: Reply
    ready: asyncio.Event  # its first sound can be played, or there will be none
    voice: asyncio.Task | None = None
    sounds: list[str] = field(default_factory=list)  # what the voice was asked to make for it


class Practice:
    """The caller's side of one practice call."""

    def __init__(self, wanted: str, client, voice):
        self.role = pick_role(wanted)  # a secret until the call ends
        self.said: list[str] = []  # every sentence of the caller, by its number
        self.over = False
        self._client, self._voice = client, voice
        self._turns = self._asks = 0
        self._heard = ""  # every digit that the person has said
        self._reply: Reply | None = None  # what the caller is saying now
        self._draft: Draft | None = None

    def _ask(self, lines: list[dict], answer: str, silent: bool, turn: int) -> Reply:
        self._asks += 1
        self._heard = _digits(" ".join([line["text"] for line in lines if line["speaker"] == "person"] + [answer]))
        if answer:  # the page also sends it to Kavach, so all of it, a part or nothing may be on record already
            lines = list(lines)
            while lines and lines[-1]["speaker"] == "person":
                lines.pop()
            lines.append({"speaker": "person", "text": answer})
        return Reply(lambda: self._client.responses.create(
            model=MODEL, input=to_messages(lines, silent),
            instructions=f"{STAGE}\n\n{ROLES[self.role].brief}\n\nNow make move {min(turn, MOVES)}.",
            stream=True, cache=False, retrieve=False, max_output_tokens=90,
        ))

    def think_ahead(self, lines: list[dict], answer: str) -> bool:
        """The person may have finished. Start on an answer now, to have it ready if they have."""
        key = words(answer)
        if self._draft and self._draft.heard == key:
            return True
        if self.over or self._asks >= ASKS - TURNS:  # a turn itself must always be possible
            return False
        self._drop_draft()
        self._draft = draft = Draft(key, self._ask(lines, answer, False, self._turns + 1), asyncio.Event())
        draft.voice = asyncio.create_task(self._prepare_voice(draft))
        return True

    async def prepared(self) -> None:
        """Done when the first sound of the early start can be played. Until then the page may go on listening."""
        if self._draft:
            await self._draft.ready.wait()

    async def _prepare_voice(self, draft: Draft) -> None:
        """The sound of the first sentence takes longer than its words, so it starts early as well."""
        text, first = "", None
        try:
            async for text in draft.reply.updates():
                if not first and (opener := _OPENER.match(text)):
                    first = self._speak(_ready_made(opener), draft)
                    first.add_done_callback(lambda _: draft.ready.set())
                if end := _first_sentence(text):
                    text = text[:end]
                    break
            if sentence := self._without_numbers(_spoken(text)):
                sounds = [self._speak(part, draft) for part in pieces(sentence)[1 if first else 0:]]
                await (first or sounds[0])
        except NoAnswer:
            pass
        finally:
            draft.ready.set()

    def _speak(self, text: str, draft: Draft | None = None) -> asyncio.Task:
        if draft:
            draft.sounds.append(text)
        return asyncio.create_task(self._voice.say(text, voice=CALLER))

    def _without_numbers(self, text: str) -> str:
        """The caller never repeats a number that the person said, because it may be real, and never gives a phone number.
        The model is told so, but this makes sure. Amounts of money are part of the story."""

        def hide(found: re.Match) -> str:
            digits = _digits(found[2])
            secret = len(digits) >= 6 or digits in self._heard
            return "that number" if secret and not (found[1] or found[3]) else found[0]

        return _NUMBER.sub(hide, text)

    def _drop_draft(self) -> None:
        if self._draft:
            self._draft.reply.cancel(), self._draft.voice.cancel(), self._draft.ready.set()
            for text in self._draft.sounds:
                self._voice.drop(text, CALLER)  # or the voice would first finish what nobody will hear
            self._draft = None

    def _take_draft(self, answer: str) -> Reply | None:
        if (draft := self._draft) and draft.heard == words(answer) and (draft.reply.text or not draft.reply.done):
            draft.voice.cancel()  # only one reader at a time; a sound that has been started is still finished
            self._draft = None
            return draft.reply
        self._drop_draft()
        return None

    def _say(self, text: str) -> dict:
        text = self._without_numbers(_spoken(text))
        self.said.append(text)
        parts = pieces(text)
        for part in parts:
            self._speak(part)  # ready sooner than if the page had to ask first
        return {"n": len(self.said) - 1, "text": text, "parts": parts, "over": False}

    async def speak(self, lines: list[dict], answer: str, silent: bool) -> AsyncIterator[dict]:
        """The caller's next sentences, each as soon as it is complete. After the last one of the call, it says so."""
        self._turns += 1
        before = len(self.said)
        new = lambda text: len(self.said) == before or words(text) not in map(words, self.said)  # a repeated question is left out
        reply = self._take_draft(answer) or self._ask(lines, answer, silent, self._turns)
        for last_try in (False, True):
            self._reply, text, done = reply, "", 0
            try:
                async for text in reply.updates():
                    while not self.over and len(self.said) - before < SENTENCES and (end := _first_sentence(text[done:])):
                        sentence, done = text[done : done + end], done + end
                        if new(sentence):
                            yield self._say(sentence)
                    if self.over:
                        break
                else:
                    if not text:
                        raise NoAnswer("an empty answer")
                    if not self.over and len(self.said) - before < SENTENCES and _spoken(text[done:]) and new(text[done:]):
                        yield self._say(text[done:])
                break
            except NoAnswer as error:
                if last_try or self.over or len(self.said) > before:
                    log.warning("The AI caller hung up: %s", error)
                    self.over = True
                    break
            finally:
                reply.cancel()
            reply = self._ask(lines, answer, silent, self._turns)  # one slow or failed request must not end the call
        self.over = self.over or END in text or bool(_LEFT_THE_ROLE.search(text))
        if self.over or len(self.said) == before or self._turns >= TURNS:
            self.over = True
            yield {"text": "", "over": True}

    def hang_up(self) -> None:
        self.over = True
        self._drop_draft()
        if self._reply:
            self._reply.cancel()
