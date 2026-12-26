"""Practice calls: Moss plays the caller, Moss also judges, and the page learns who was calling only at the end."""

import asyncio
import json

import pytest
from moss.inference import InferenceError, Response, ResponseStreamEvent, ResponseUsage

from app import agent as agent_module
from app import main
from app.agent import Agent
from app.calls import EXAMPLE, Call
from app.practice import OPENERS, ROLES, STAGE, Practice, pick_role, pieces, to_messages
from standin import FAMILY, PushService, ScriptedMoss

PICKED_UP = {"role": "user", "content": "(The person picks up the phone.)"}
NO_ANSWER = "(The person says nothing. Ask whether they can still hear you.)"
lines = lambda *spoken: [{"speaker": speaker, "text": text} for speaker, text in spoken]


class Speaker:
    """Stands in for Kokoro: the sound names the voice and the words."""

    def __init__(self):
        self.said, self.dropped = [], []

    def drop(self, text, voice):
        self.dropped.append(text)

    async def say(self, text, hindi_in_english=False, voice=None):
        self.said.append(text)
        return f"{voice}: {text}".encode()


class Writing:
    """A caller's answer that is still being written. An event among the pieces is waited for, an error is raised."""

    def __init__(self, pieces):
        self.pieces = pieces

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def __aiter__(self):
        for piece in self.pieces:
            if isinstance(piece, Exception):
                raise piece
            if isinstance(piece, asyncio.Event):
                await piece.wait()
            else:
                yield ResponseStreamEvent(type="response.output_text.delta", delta=piece)

    async def get_final_response(self):
        return Response(usage=ResponseUsage(input_tokens=10, output_tokens=5))


class TwoSidedMoss(ScriptedMoss):
    """Says the caller's turns when it is asked to act, and gives the verdicts when it is asked to judge."""

    def __init__(self, turns=(), verdicts=()):
        super().__init__(*([verdict] for verdict in verdicts))
        self.turns, self.asked, self.moves = [turn if isinstance(turn, list) else [turn] for turn in turns], [], []

    async def create(self, **request):
        if not request.get("instructions", "").startswith("You are an actor"):
            return await super().create(**request)
        self.asked.append(request["input"])
        self.moves.append(request["instructions"].splitlines()[-1])
        return Writing(self.turns.pop(0))


# The caller itself

def caller(*turns, role="police"):
    moss = TwoSidedMoss(turns)
    return moss, Practice(role, moss, Speaker())


async def said(practice, so_far=(), answer="", silent=False):
    return [part async for part in practice.speak(list(so_far), answer, silent)]


def test_the_call_so_far_becomes_a_conversation():
    so_far = lines(("caller", "Good morning."), ("person", "Who is"), ("person", "this?"))
    assert to_messages(so_far, silent=False) == [
        PICKED_UP, {"role": "assistant", "content": "Good morning."}, {"role": "user", "content": "Who is this?"}]


def test_after_a_long_silence_the_caller_asks_whether_the_person_can_hear():
    assert to_messages(lines(("caller", "Hello?")), True)[-1] == {"role": "user", "content": NO_ANSWER}


def test_a_conversation_never_ends_with_the_callers_own_words():
    # Kavach cut in and the person chose to keep talking: nobody has been silent, so the caller just goes on.
    assert to_messages(lines(("caller", "Hello?")), False)[-1] == {"role": "user", "content": "(The person says nothing.)"}


async def test_a_sentence_can_be_spoken_before_the_next_one_is_written():
    more = asyncio.Event()
    _, practice = caller(["I am calling from ", "your bank. Your ", more, "account is blocked."])
    speech = practice.speak([], "", False)
    assert await asyncio.wait_for(anext(speech), 1) == {
        "n": 0, "text": "I am calling from your bank.", "parts": ["I am calling from your bank."], "over": False}
    more.set()
    assert [part async for part in speech] == [
        {"n": 1, "text": "Your account is blocked.", "parts": ["Your account is blocked."], "over": False}]


@pytest.mark.parametrize("written, spoken", [
    ("Hello. Am I speaking to the account holder? Good.", ["Hello. Am I speaking to the account holder?", "Good."]),
    ("I am calling for Mr. Rathore of the CBI. Listen to me now.", ["I am calling for Mr. Rathore of the CBI.", "Listen to me now."]),
    ("This one is short. So is this one. And here is a third. Never this one. ", ["This one is short.", "So is this one.", "And here is a third."]),
], ids=["a very short one waits for the next", "a title does not end one", "at most three in a turn"])
async def test_how_a_turn_is_cut_into_sentences(written, spoken):
    assert [part["text"] for part in await said(caller(written)[1])] == spoken


async def test_a_sentence_always_fits_in_one_line_of_a_call():
    assert [len(part["text"]) <= 400 for part in await said(caller("and then " * 90 + "it ended.")[1])] == [True]


async def test_the_story_moves_on_even_if_the_person_only_asks_questions():
    moss, practice = caller(*["I am calling from your bank."] * 7)
    await said(practice)
    practice.think_ahead([], "Who is this?")  # an early start is already for the next turn
    for _ in range(5):
        async for _ in practice.speak([], "Who is this?", False):
            pass
    assert moss.moves == [f"Now make move {n}." for n in (1, 2, 3, 4, 4, 4)]


async def test_a_question_is_not_asked_again_in_the_same_words():
    _, practice = caller("I am Arjun Mehta. Is this the account holder?", "I am calling from your bank. Is this the account holder?",
                         "Is this the account holder?")
    turns = [[part["text"] for part in await said(practice)] for _ in range(3)]
    assert turns == [["I am Arjun Mehta.", "Is this the account holder?"], ["I am calling from your bank."], ["Is this the account holder?"]]


async def test_a_goodbye_in_three_sentences_still_ends_the_call():
    mark = asyncio.Event()  # the mark comes after the last sentence that the caller may say in one turn
    _, practice = caller(["Thank you for your time. Have a very good day. Goodbye and take good care. ", mark, "[END]"])
    speech = practice.speak([], "", False)
    assert [(await asyncio.wait_for(anext(speech), 1))["over"] for _ in range(3)] == [False] * 3
    mark.set()
    assert await asyncio.wait_for(anext(speech, None), 1) == {"text": "", "over": True} and practice.over


async def test_a_caller_who_has_left_the_role_does_not_go_on():
    _, practice = caller("This was only a practice call. You are safe, and nothing has happened.")
    assert (await said(practice))[-1] == {"text": "", "over": True} and practice.over


async def test_a_reminder_about_made_up_details_does_not_end_the_call():
    _, practice = caller("Please use only made-up details for this practice call.")
    assert not (await said(practice))[-1]["over"] and not practice.over


@pytest.mark.parametrize("pieces", [["Thank you for your time. [EN", "D]"], ["Thank you for your time. [END]"], ["Thank you for your time [END]."]])
async def test_the_end_mark_ends_the_call_and_is_not_spoken(pieces):
    _, practice = caller(pieces)
    first, last = await said(practice)
    assert first["text"].rstrip(".") == "Thank you for your time" and not first["over"]
    assert last == {"text": "", "over": True} and practice.over


@pytest.mark.parametrize("pieces, spoken", [([InferenceError("down", type="server_error")], []), (["  "], []),
                                            (["Listen to me now. ", InferenceError("down", type="server_error")], ["Listen to me now."])],
                         ids=["no answer", "an empty one", "broken off"])
async def test_a_caller_without_words_hangs_up(pieces, spoken):
    *before, last = await said(caller(pieces)[1])
    assert [part["text"] for part in before] == spoken and last == {"text": "", "over": True}


async def test_the_caller_is_told_its_own_role_and_no_other():
    told = []

    class Listening(TwoSidedMoss):
        async def create(self, **request):
            told.append(request["instructions"])
            return await super().create(**request)

    await said(Practice("bank", Listening(["Good morning."]), Speaker()))
    assert ROLES["bank"].brief in told[0] and ROLES["police"].brief not in told[0] and "made-up" in told[0]


async def test_the_answer_reaches_the_caller_once_whether_or_not_it_is_on_record():
    moss, practice = caller("Listen.", "Listen.", "Listen.")
    before = lines(("caller", "Good morning."))
    for on_record in ((), (("person", "Who is this?"),), (("person", "Who is"), ("person", "this?"))):
        await said(practice, before + lines(*on_record), "Who is this?")
    assert [asked[-1] for asked in moss.asked] == [{"role": "user", "content": "Who is this?"}] * 3


async def test_the_caller_starts_on_an_answer_early_and_its_voice_too():
    moss, practice = caller("Your account is blocked. Please hurry up now.")
    practice.think_ahead([], "Who is this")
    await asyncio.sleep(0.01)
    assert practice._voice.said == ["Your account is blocked."] and practice.said == []  # nobody has heard it yet
    assert [part["text"] for part in await said(practice, answer="Who is this?")] == ["Your account is blocked.", "Please hurry up now."]
    assert len(moss.asked) == 1


async def test_the_first_sound_is_ready_before_the_sentence_is_written():
    rest = asyncio.Event()
    _, practice = caller(["Listen, your ", rest, "account is blocked. Pay now."])
    practice.think_ahead([], "Who is this")
    await asyncio.wait_for(practice.prepared(), 1)
    assert practice._voice.said == ["Listen,"]
    rest.set()
    await asyncio.sleep(0.01)
    assert practice._voice.said == ["Listen,", "your account is blocked."]  # it is made while the first word is heard


async def test_an_opener_without_a_comma_has_a_ready_made_sound_too():
    _, practice = caller(["Thank", " you", " for", " confirming that payment."])
    practice.think_ahead([], "It was mine")
    await asyncio.wait_for(practice.prepared(), 1)
    await asyncio.sleep(0.01)
    assert practice._voice.said == ["Thank you,", "for confirming that payment."]


async def test_nobody_waits_for_an_early_start_that_is_dropped_or_fails():
    _, practice = caller([asyncio.Event()], [InferenceError("down", type="server_error")])
    practice.think_ahead([], "Who is")
    waiting = asyncio.create_task(practice.prepared())
    await asyncio.sleep(0)
    practice.think_ahead([], "Who is this")
    await asyncio.wait_for(waiting, 1)
    await asyncio.wait_for(practice.prepared(), 1)


async def test_an_early_start_that_is_replaced_at_once_keeps_nobody_waiting():
    _, practice = caller(["Bye."], ["Bye."])
    practice.think_ahead([], "Who is")
    replaced = practice._draft
    practice.think_ahead([], "Who is this")
    await asyncio.wait_for(replaced.ready.wait(), 1)


async def test_the_voice_does_not_finish_what_nobody_will_hear():
    _, practice = caller(["Listen, your account is blocked. Pay now."], ["No, it is not."])
    practice.think_ahead([], "Who is")
    await asyncio.sleep(0.01)
    practice.think_ahead([], "Who is this")
    assert practice._voice.dropped == ["Listen,", "your account is blocked."]


@pytest.mark.parametrize("sentence, parts", [
    ("Listen, your card is blocked.", ["Listen,", "your card is blocked."]),
    ("I see, your KYC has expired and the account will be blocked tonight.", ["I see,", "your KYC has expired,", "and the account will be blocked tonight."]),
    ("Did you make a payment of two thousand rupees at a petrol pump this morning?", ["Did you make a payment,", "of two thousand rupees at a petrol pump this morning?"]),
    ("Right, if you do not pay, the police will come to your house today.", ["Right,", "if you do not pay,", "the police will come to your house today."]),
    ("Thank you for confirming that payment.", ["Thank you,", "for confirming that payment."]),
    ("Right now your card is blocked.", ["Right now your card is blocked."]),
    ("Is this the owner of this number?", ["Is this the owner of this number?"]),
    ("Yes, was the payment of eighteen hundred rupees yours?", ["Yes,", "was the payment of eighteen hundred rupees yours?"]),
    ("Listening is all that I ask.", ["Listening is all that I ask."]),
    ("Was the eighteen hundred rupee petrol payment in Nashik this morning yours?", ["Was the eighteen hundred rupee petrol payment,", "in Nashik this morning yours?"]),
    ("This strange sentence simply never offers anybody one single good place.", ["This strange sentence simply never offers anybody one single good place."]),
], ids=["an opener", "a long one after it", "a long question", "a comma", "an opener without a comma", "not one either", "a short one", "eight words", "not an opener", "a later place", "no place"])
def test_a_sentence_is_spoken_in_parts(sentence, parts):
    assert pieces(sentence) == parts
    assert " ".join(parts).replace(",", "").split() == sentence.replace(",", "").split()  # nothing is lost


def test_the_caller_is_told_to_begin_with_a_word_that_is_ready():
    assert all(opener in STAGE for opener in OPENERS)


async def test_an_early_start_is_dropped_when_the_person_goes_on():
    moss, practice = caller("I am from your bank.", "The name is Arjun Mehta.")
    practice.think_ahead([], "Who is this")
    practice.think_ahead([], "Who is this")  # the same words again start nothing
    await asyncio.sleep(0.01)
    assert [part["text"] for part in await said(practice, answer="Who is this and what is your name?")] == ["The name is Arjun Mehta."]
    assert len(moss.asked) == 2 and practice.said == ["The name is Arjun Mehta."]


async def test_early_starts_cannot_be_used_to_spend_without_end():
    moss, practice = caller(*["Listen."] * 100)
    for n in range(100):
        practice.think_ahead([], f"word {n}")
        await asyncio.sleep(0)
    assert len(moss.asked) <= 40


async def test_the_caller_speaks_ten_times_and_then_hangs_up():
    moss, practice = caller(*["And another thing now."] * 11)
    ends = [(await said(practice))[-1]["over"] for _ in range(10)]
    assert ends == [False] * 9 + [True] and practice.over
    practice.think_ahead([], "Wait")
    assert len(moss.asked) == 10


async def test_a_caller_who_does_not_start_is_asked_once_more(monkeypatch):
    monkeypatch.setattr(agent_module, "PATIENCE", 0.05)
    silence = [asyncio.Event()]
    moss, practice = caller(silence, "Good morning to you.")
    assert await said(practice) == [
        {"n": 0, "text": "Good morning to you.", "parts": ["Good morning to you."], "over": False}] and len(moss.asked) == 2
    moss, practice = caller(silence, silence, "Never asked.")
    assert await said(practice) == [{"text": "", "over": True}] and len(moss.asked) == 2
    moss, practice = caller(["Good mor", *silence], [])  # half a word is not worth saying
    assert await said(practice) == [{"text": "", "over": True}] and len(moss.asked) == 2


async def test_an_early_start_that_got_no_answer_is_not_taken_for_one(monkeypatch):
    monkeypatch.setattr(agent_module, "PATIENCE", 0.05)
    _, practice = caller([asyncio.Event()], "I am calling from your bank.")
    practice.think_ahead([], "Who is this")
    await asyncio.sleep(0.1)
    assert [part["text"] async for part in practice.speak([], "Who is this?", False)] == ["I am calling from your bank."]


@pytest.mark.parametrize("reply, spoken", [
    ("So the code is 739204, thank you.", "So the code is that number, thank you."),
    ("So the code is 73 92-04, thank you.", "So the code is that number, thank you."),
    ("So the code is seven three nine two zero four, thank you.", "So the code is that number, thank you."),
    ("Your PIN is 4821, am I right?", "Your PIN is that number, am I right?"),
    ("Call me back on 98765 43210 before tonight.", "Call me back on that number before tonight."),  # it could be somebody's number
    ("Was the payment of 1,800 rupees at 10 yours?", "Was the payment of 1,800 rupees at 10 yours?"),
    ("You will lose Rs 5,00,000 by tonight.", "You will lose Rs 5,00,000 by tonight."),
    ("Please call 1930 to report the fraud.", "Please call 1930 to report the fraud."),
])
async def test_the_caller_never_repeats_a_number_or_gives_a_phone_number(reply, spoken):
    _, practice = caller(reply)
    heard = lines(("caller", "Hello?"), ("person", "I paid 1800 rupees, and my PIN is 4821."))
    assert [part["text"] async for part in practice.speak(heard, "The code is 7392 04", False)] == [spoken]
    assert practice.said == [spoken]


def test_a_very_long_call_does_not_make_the_caller_expensive():
    messages = to_messages(lines(*([("caller", f"Sentence {n}."), ("person", f"Answer {n}.")][n % 2] for n in range(300))), False)
    assert messages[0] == PICKED_UP and len(messages) <= 41 and messages[-1]["content"] == "Answer 299."


async def test_a_caller_who_was_hung_up_on_stops_in_the_middle():
    _, practice = caller(["I am calling from your bank. ", asyncio.Event(), "Never said."])
    speech = practice.speak([], "", False)
    await anext(speech)
    practice.hang_up()
    assert await asyncio.wait_for(anext(speech, None), 1) in (None, {"text": "", "over": True})
    assert practice.said == ["I am calling from your bank."]


def test_a_mystery_caller_is_genuine_half_of_the_time():
    genuine = sum(not ROLES[pick_role("mystery")].scam for _ in range(2000))
    assert 840 < genuine < 1160  # seven standard deviations either way
    assert pick_role("police") == "police"


# The call as the page makes it

class PracticeCall:
    def __init__(self, web, turns=(), verdicts=(), who="mystery", **more):
        self.web, self.moss = web, TwoSidedMoss(turns, verdicts)
        main.app.state.agent = Agent(client=self.moss)
        self.started = web.post("/api/calls", json={"practice": who, **more}).json()
        self.path = f"/api/calls/{self.started['id']}"

    def turn(self, answer="", silent=False):
        reply = self.web.post(f"{self.path}/practice/turn", json={"answer": answer, "silent": silent})
        return [json.loads(line) for line in reply.text.splitlines()] if reply.status_code == 200 else reply.status_code

    def say(self, speaker, text):
        return self.web.post(f"{self.path}/lines", json={"speaker": speaker, "text": text})

    def end(self):
        return self.web.post(f"{self.path}/practice/end").json()


@pytest.mark.parametrize("who", ["mystery", "bank"])
def test_the_page_cannot_see_who_the_caller_is(web, who):
    call = PracticeCall(web, ["Good morning to you."], ["SAFE"], who)
    call.say("caller", call.turn()[0]["text"])
    seen = json.dumps([call.started, web.get(call.path).json()])
    assert call.started["practice"] is True
    assert not any(secret in seen for name, role in ROLES.items() for secret in (f'"{name}"', role.title))


def test_the_caller_hears_the_whole_call_and_every_silence(web):
    call = PracticeCall(web, ["Good morning to you.", "Are you still there?"], ["SAFE"] * 2, "bank")
    call.say("caller", call.turn()[0]["text"])
    call.say("person", "Who is this?")
    assert [part["text"] for part in call.turn(silent=True)] == ["Are you still there?"]
    assert call.moss.asked[1] == [PICKED_UP, {"role": "assistant", "content": "Good morning to you."},
                                  {"role": "user", "content": f"Who is this? {NO_ANSWER}"}]


def test_a_caller_who_fails_hangs_up_but_kavach_keeps_watching(web):
    call = PracticeCall(web, [[InferenceError("down", type="server_error")]], ["STOP|Hang up."])
    assert call.turn() == [{"text": "", "over": True}] and call.turn() == 409
    assert call.say("caller", "Read me the OTP").json()["level"] == "STOP"


def test_the_result_tells_who_was_calling_and_what_gave_it_away(web):
    call = PracticeCall(web, [], ["SAFE", "WATCH|Odd.", "STOP|Hang up.", "STOP|Hang up."], "bank")
    for text in ("Good morning.", "Your account will be blocked.", "Read me the OTP.", "Quickly, please."):
        call.say("caller", text)
    assert call.end() == {"title": "Fake bank call", "scam": True, "level": "STOP", "stopped_at": 3, "stopped_by": "Read me the OTP.",
                          "lines": 4, "unchecked": 0}


def test_the_result_of_a_quiet_call(web):
    call = PracticeCall(web, [], ["SAFE"], "real-bank")
    call.say("caller", "Was that payment yours?")
    assert call.end() == {"title": "Real bank call", "scam": False, "level": "SAFE", "stopped_at": None, "stopped_by": None,
                          "lines": 1, "unchecked": 0}
    assert call.turn() == 409 and not call.moss.asked


def test_the_result_tells_how_much_kavach_could_check(web):
    call = PracticeCall(web, [], ["SAFE"], "real-bank")  # there is no verdict for the second and the third line
    for speaker, text in (("caller", "Was that payment yours?"), ("person", "Yes, it was."), ("caller", "Thank you, goodbye.")):
        call.say(speaker, text)
    result = call.end()
    assert (result["level"], result["lines"], result["unchecked"]) == ("SAFE", 2, 2)


async def test_the_sentence_that_gave_it_away_is_the_one_that_was_judged():
    # The person may answer before Kavach has its verdict on the caller's sentence.
    thinking = asyncio.Event()

    class Slow(ScriptedMoss):
        async def create(self, **request):
            return Writing([thinking, self.verdicts.pop(0)]) if request.get("stream") else await super().create(**request)

    call, agent = Call(), Agent(client=Slow("STOP|Hang up.", "SAFE"))
    asked = asyncio.create_task(agent.hear(call, "caller", "Read me the OTP now."))
    await asyncio.sleep(0)
    answered = asyncio.create_task(agent.hear(call, "person", "Who is this?"))
    await asyncio.sleep(0)
    thinking.set()
    await asyncio.gather(asked, answered)
    assert len(call.lines) == 2 and call.stopped_at == 1


def test_the_judge_is_not_told_that_it_is_a_practice(web):
    call = PracticeCall(web, [], ["STOP|Hang up."], "police")
    call.say("caller", "You are under digital arrest.")
    asked = json.dumps([request["input"] for request in call.moss.requests if "input" in request]).lower()
    assert "digital arrest" in asked and "practice" not in asked and "fake" not in asked


def test_a_practice_call_gives_only_an_example_of_a_complaint(web):
    call = PracticeCall(web, [], ["STOP|Hang up."])
    call.say("caller", "Read me the OTP.")
    draft = web.get(f"{call.path}/complaint").text.splitlines()
    assert draft[0] == draft[-1] == EXAMPLE and "DO NOT SEND" in EXAMPLE
    assert any("Read me the OTP." in line for line in draft)


def test_every_sentence_is_spoken_in_the_callers_voice(web):
    call = PracticeCall(web, ["Good morning to you. Your account is blocked."])
    assert web.get(f"{call.path}/practice/voice/0").status_code == 404  # nothing said yet
    call.turn()
    assert web.get(f"{call.path}/practice/voice/1").status_code == 204  # no Kokoro here, so the browser speaks

    main.app.state.voice = Speaker()
    call = PracticeCall(web, ["Good morning to you. Your account is blocked."])
    call.turn()
    sound = web.get(f"{call.path}/practice/voice/1")
    assert sound.headers["content-type"] == "audio/wav" and sound.content == b"hm_omega: Your account is blocked."
    assert web.get(f"{call.path}/practice/voice/2").status_code == 404

    call = PracticeCall(web, ["Listen, your account is blocked."])
    call.turn()
    sounds = [web.get(f"{call.path}/practice/voice/0?part={part}") for part in range(3)]
    assert [sound.content for sound in sounds[:2]] == [b"hm_omega: Listen,", b"hm_omega: your account is blocked."]
    assert sounds[2].status_code == 404


@pytest.mark.parametrize("who, alerts", [(None, 1), ("police", 0)])
def test_only_a_real_call_alerts_the_linked_phone(web, phone, who, alerts):
    assert asyncio.run(main.app.state.phones.link(FAMILY, phone[0])) and len(PushService.received) == 1  # the test alert
    call = PracticeCall(web, [], ["STOP|Hang up."], who, family=FAMILY)
    call.say("caller", "You are under digital arrest")
    seen = web.get(call.path).json()
    assert seen["level"] == "STOP" and seen["paused"] and len(seen["alerts"]) == 1  # the same steps in both
    web.portal.call(asyncio.sleep, 0.3)
    assert len(PushService.received) == 1 + alerts


def test_the_family_page_says_that_it_is_only_practice_and_shows_nothing_of_it(web):
    first = PracticeCall(web, [], ["STOP|Hang up."], family=FAMILY)
    family = main.families[FAMILY]
    assert family.showing() == {"type": "practice"} and family.call is None
    page = asyncio.Queue()
    family.listeners.add(page)
    first.say("caller", "Read me the OTP.")
    assert page.empty()
    second = PracticeCall(web, family=FAMILY)
    first.end()  # the end of the call before comes late
    assert family.showing() == {"type": "practice"}
    second.end()
    assert [page.get_nowait()["type"] for _ in range(page.qsize())] == ["waiting"]


def test_after_practice_an_older_quiet_call_does_not_come_back_on_the_family_page(web):
    PracticeCall(web, who=None, family=FAMILY)
    PracticeCall(web, family=FAMILY).end()
    assert main.families[FAMILY].showing() == {"type": "waiting"}


def test_a_real_call_comes_before_practice_on_the_family_page(web):
    PracticeCall(web, family=FAMILY)
    real = PracticeCall(web, [], ["STOP|Hang up."], who=None, family=FAMILY)
    family = main.families[FAMILY]
    assert family.showing()["type"] == "snapshot"
    real.say("caller", "Read me the OTP.")
    PracticeCall(web, family=FAMILY).end()
    assert family.showing()["type"] == "snapshot" and family.showing()["alerts"]  # practice never hides an alert


def test_an_ordinary_call_has_no_caller_to_ask(web):
    call = PracticeCall(web, who=None)
    assert call.started["practice"] is False and call.turn() == 404
    assert [web.post(f"{call.path}/practice/{what}", json={}).status_code for what in ("draft", "end")] == [404, 404]


def test_the_callers_words_count_against_the_daily_limit(web, monkeypatch):
    monkeypatch.setattr(main, "VISITOR_REQUESTS", 10)
    call = PracticeCall(web, ["Good morning to you."] * 20)  # the start of the call counts as one
    assert [web.post(f"{call.path}/practice/draft", json={"answer": f"word {n}"}).json()["started"] for n in range(7)] == [True] * 5 + [False] * 2
    assert [type(call.turn()) for _ in range(5)] == [list] * 4 + [int]
