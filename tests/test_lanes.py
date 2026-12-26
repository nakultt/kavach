"""How the two lanes work together, checked against a scripted stand-in for Moss."""

import asyncio
from urllib.parse import urlparse

import pytest
from moss import MossInference
from moss.inference import InferenceError, Response, ResponseFunctionToolCall, ResponseUsage
from standin import ScriptedMoss

from app.agent import REMINDERS, Agent, reminder
from app.calls import Call
from app.knowledge import INDEX, Playbooks


async def play(moss, *lines):
    call, agent = Call(), Agent(client=moss)
    for line in lines:
        await agent.hear(call, "caller", line)
    return call


async def test_an_ordinary_line_costs_one_request():
    moss = ScriptedMoss(["SA", "FE"])
    call = await play(moss, "Your parcel is here")
    assert len(voice_requests(moss)) == 1 and not moss.tool_requests and call.level == "SAFE"


async def test_a_scam_line_must_lead_to_a_tool_call():
    moss = ScriptedMoss(["STOP", "|", "Hang up."], tools=[("notify_guardian", {"message": "Call PERSON"}), ("pause_payment", {"reason": "Fraud"})])
    call = await play(moss, "Transfer two lakh now")
    assert moss.tool_requests[0]["tool_choice"] == "required"
    assert call.paused and call.alerts[0]["text"] == "Call your family member"
    assert call.advice == [{"n": 0, "level": "STOP", "text": "Hang up."}]


async def test_the_tool_request_waits_for_the_first_word():
    moss = ScriptedMoss(["WATCH|", "Odd."])
    await play(moss, "I am from the police")
    assert ["stream" in r for r in moss.requests if r.get("stream") or "tools" in r] == [True, False]


async def test_an_odd_start_does_not_keep_an_ordinary_call_busy():
    moss = ScriptedMoss(["WATCH|Odd."], ["SAFE"])
    call = await play(moss, "I am from the police station", "Please collect your passport form")
    assert len(moss.tool_requests) == 1 and call.level == "WATCH"


async def test_a_scam_stays_a_scam_when_the_caller_turns_friendly():
    moss = ScriptedMoss(["STOP|Hang up."], ["SAFE"])
    call = await play(moss, "Send me the OTP", "Just kidding, have a nice day")
    assert len(moss.tool_requests) == 2 and call.level == "STOP"


async def test_broken_tool_arguments_do_no_harm():
    class Broken(ScriptedMoss):
        async def create(self, **request):
            reply = await super().create(**request)
            if "tools" in request:
                return Response(output=[ResponseFunctionToolCall(call_id="c", name="save_evidence", arguments="{oops")], usage=ResponseUsage())
            return reply

    moss = Broken(["STOP|Hang up."])
    call = await play(moss, "Send me the OTP")
    assert call.level == "STOP" and not call.evidence


async def test_a_scam_is_named_with_its_official_source():
    call = await play(ScriptedMoss(["STOP|Do not dial it.|call-forwarding"]), "Dial star 21 star now")
    assert call.scam["name"] == "call forwarding scam" and call.scam["source"].startswith("I4C")


async def test_the_name_is_judged_over_the_whole_call():
    moss = ScriptedMoss(["STOP|No.|otp-request"], ["STOP|No.|sim-swap"], ["STOP|No.|sim-swap"], ["STOP|No.|otp-request"])
    call = await play(moss, "one", "two", "three", "four")
    assert call.scam["id"] == "otp-request"  # two each, so the earlier one stays


@pytest.mark.parametrize("made_up", ["other", "genuine-bank-call", "no-such-playbook", ""])
async def test_only_known_scams_are_named(made_up):
    call = await play(ScriptedMoss([f"STOP|Hang up.|{made_up}"]), "Send money")
    assert call.level == "STOP" and call.scam is None


@pytest.mark.parametrize("failure", ["error", "no tools"])
async def test_the_family_is_alerted_even_if_the_action_lane_fails(failure):
    class Failing(ScriptedMoss):
        async def create(self, **request):
            if "tools" in request and failure == "error":
                raise InferenceError("down", type="server_error")
            return await super().create(**request)

    call = await play(Failing(["STOP|Hang up."]), "Transfer two lakh now")
    assert call.paused and len(call.alerts) == 1


async def test_the_connection_outlives_a_pause_in_the_call():
    async with MossInference("id", "key") as client:
        assert client._pool()._transport._pool._keepalive_expiry == 45


# Reading ahead between two lines

def voice_requests(moss):
    return [r for r in moss.requests if r.get("stream")]


def read_ahead(moss):
    return [r for r in moss.requests if not r.get("stream") and "tools" not in r]


@pytest.mark.parametrize("size", range(3456, 3456 + 64))
def test_a_reminder_fills_the_cache_block_and_goes_just_past_its_end(size):
    text = reminder(size)
    tokens = 4 + sum(count for rule, count in REMINDERS.items() if rule in text) if text else 0
    assert size % 64 == 0 and not text or 1 <= (size + tokens) % 64 <= 9


async def test_the_next_line_continues_what_was_loaded_during_the_pause():
    moss = ScriptedMoss(["SAFE"], ["SAFE"])
    call, agent = Call(), Agent(client=moss)
    await agent.hear(call, "caller", "Good morning")
    await asyncio.sleep(0.01)
    [ahead] = read_ahead(moss)
    assert ahead["input"][:2] == [{"role": "user", "content": "CALLER: Good morning"}, {"role": "assistant", "content": "SAFE"}]
    loaded = ahead["input"][2]["content"]
    assert loaded.startswith("[REMINDER ") and ahead["max_output_tokens"] == 1
    await agent.hear(call, "person", "Who is this?")
    assert voice_requests(moss)[1]["input"] == [*ahead["input"][:2], {"role": "user", "content": loaded + "PERSON: Who is this?"}]


class SlowToLoad(ScriptedMoss):
    async def create(self, **request):
        if not request.get("stream") and "tools" not in request:
            await asyncio.sleep(0.02)
        return await super().create(**request)


async def test_the_first_line_of_a_call_is_prepared_too():
    moss = ScriptedMoss(["SAFE"])
    agent = Agent(client=moss)
    await agent.warm_up()
    loaded = moss.requests[-1]["input"][0]["content"]
    assert loaded.startswith("[REMINDER ")
    await agent.hear(Call(), "caller", "Good morning")
    assert voice_requests(moss)[0]["input"] == [{"role": "user", "content": loaded + "CALLER: Good morning"}]


async def test_the_prompt_is_measured_once_and_again_only_when_it_has_changed():
    moss, playbooks = ScriptedMoss(["SAFE"]), Playbooks()
    agent = Agent(client=moss, playbooks=playbooks)
    await agent.warm_up(), await agent.warm_up()
    assert len(moss.requests) == 3
    playbooks.add_from_index([{"id": "new-scam", "text": "A new trick.", "name": "new scam"}])
    await agent.hear(Call(), "caller", "Good morning")
    assert voice_requests(moss)[0]["input"][0]["content"] == "CALLER: Good morning"  # what was loaded no longer fits
    before = len(moss.requests)
    await agent.warm_up()
    assert len(moss.requests) - before >= 2 and "A new trick." in moss.requests[-1]["instructions"]


async def test_a_line_that_comes_at_once_does_not_wait_for_it():
    moss = SlowToLoad(["SAFE"], ["SAFE"])
    await play(moss, "Good morning", "Who is this?")
    assert voice_requests(moss)[1]["input"][-1]["content"] == "CALLER: Who is this?"


async def test_nothing_is_loaded_when_moss_searches_the_playbooks():
    moss = ScriptedMoss(["SAFE"])
    await Agent(client=moss, playbooks=Playbooks(limit=100)).hear(Call(), "caller", "Good morning")
    await asyncio.sleep(0.01)
    assert not read_ahead(moss)  # the text that is found changes the prompt every time


async def test_what_was_loaded_for_one_line_is_not_used_for_a_later_one():
    moss = SlowToLoad(["SAFE"], ["SAFE"], ["SAFE"])
    call, agent = Call(), Agent(client=moss)
    await agent.hear(call, "caller", "One")
    await agent.hear(call, "caller", "Two")  # before the first load has finished
    await asyncio.sleep(0.05)
    await agent.hear(call, "caller", "Three")
    last = voice_requests(moss)[2]["input"]
    assert last[2]["content"] == "CALLER: Two" and last[4]["content"] == read_ahead(moss)[-1]["input"][4]["content"] + "CALLER: Three"


async def test_a_failed_load_does_no_harm():
    class NoLoading(ScriptedMoss):
        async def create(self, **request):
            if not request.get("stream"):
                raise InferenceError("busy", type="rate_limit_error")
            return await super().create(**request)

    moss = NoLoading(["SAFE"], ["SAFE"])
    call, agent = Call(), Agent(client=moss)
    await agent.hear(call, "caller", "Good morning")
    await asyncio.sleep(0.01)
    verdict = await agent.hear(call, "caller", "Who is this?")
    assert "offline" not in verdict and voice_requests(moss)[1]["input"][-1]["content"] == "CALLER: Who is this?"


async def test_the_reminder_stays_between_kavach_and_moss():
    moss = ScriptedMoss(["SAFE"], ["STOP|Hang up."])
    call, agent = Call(), Agent(client=moss)
    await agent.hear(call, "caller", "Good morning")
    await asyncio.sleep(0.01)
    await agent.hear(call, "caller", "Read me the OTP")
    assert "[REMINDER" in voice_requests(moss)[1]["input"][-1]["content"]
    assert "[REMINDER" not in str(call.snapshot()) and "[REMINDER" not in str(moss.tool_requests[0]["input"])


# Starting before the line is finished

async def test_an_early_start_is_used_when_the_line_ends_up_the_same():
    moss = ScriptedMoss(["STOP|", "Hang up."])
    call, agent = Call(), Agent(client=moss)
    assert agent.start_early(call, "caller", "share your screen with me")
    await asyncio.sleep(0.01)
    verdict = await agent.hear(call, "caller", "Share your screen, with me.")
    assert verdict["early"] and verdict["level"] == "STOP" and call.draft is None
    assert len(voice_requests(moss)) == 1
    assert call.voice_items[0] == voice_requests(moss)[0]["input"][-1]  # the history is what Moss has in its cache


@pytest.mark.parametrize("speaker, text", [("caller", "please share your screen with your son"), ("person", "please share your screen")])
async def test_an_early_start_is_dropped_when_the_line_changes(speaker, text):
    moss = ScriptedMoss(["STOP|Wrong."], ["SAFE"])
    call, agent = Call(), Agent(client=moss)
    agent.start_early(call, "caller", "please share your screen")
    verdict = await agent.hear(call, speaker, text)
    assert not verdict["early"] and verdict["level"] == call.level == "SAFE"


async def test_an_early_start_never_reaches_the_call_by_itself():
    call, agent = Call(), Agent(client=ScriptedMoss(["STOP|Hang up."]))
    agent.start_early(call, "caller", "please share your screen")
    await asyncio.sleep(0.01)
    assert call.level == "SAFE" and not (call.lines or call.voice_items or call.alerts)


async def test_a_failed_early_start_is_asked_again():
    class FirstFails(ScriptedMoss):
        async def create(self, **request):
            if not self.requests:
                self.requests.append(request)
                raise InferenceError("down", type="server_error")
            return await super().create(**request)

    call, agent = Call(), Agent(client=FirstFails(["STOP|Hang up."]))
    agent.start_early(call, "caller", "please share your screen")
    await asyncio.sleep(0.01)
    assert (await agent.hear(call, "caller", "please share your screen"))["level"] == "STOP"


async def test_an_unexpected_error_falls_back_to_the_fixed_rules():
    class Odd(ScriptedMoss):
        async def create(self, **request):
            raise RuntimeError("something new")

    call = await asyncio.wait_for(play(Odd(), "You are under digital arrest", "Tell nobody. Transfer to the safe account"), 2)
    assert call.level == "STOP" and call.paused and len(call.lines) == 2


@pytest.mark.parametrize("stuck", ["voice", "action"])
async def test_a_moss_that_hangs_does_not_leave_the_person_waiting(monkeypatch, stuck):
    monkeypatch.setattr("app.agent.PATIENCE", 0.05)

    class Hanging(ScriptedMoss):
        async def create(self, **request):
            if ("tools" in request) == (stuck == "action"):
                await asyncio.sleep(60)
            return await super().create(**request)

    call = await asyncio.wait_for(play(Hanging(["STOP|Hang up."]), "You are under digital arrest"), 1)
    assert call.level == "STOP" and call.paused and len(call.alerts) == 1


async def test_a_failure_is_shown_and_clears_when_moss_is_back():
    class Flaky(ScriptedMoss):
        async def create(self, **request):
            if len(self.requests) == 0:
                self.requests.append(request)
                raise InferenceError("down", type="server_error")
            return await super().create(**request)

    call, agent = Call(), Agent(client=Flaky(["SAFE"]))
    first = await agent.hear(call, "caller", "Please transfer two lakh rupees")
    assert first["offline"] == call.offline == "Moss cannot be reached." and call.level == "SAFE"
    assert "offline" not in await agent.hear(call, "caller", "Hello?") and call.offline is None


async def test_an_empty_reply_counts_as_a_failure():
    call = await play(ScriptedMoss([" "]), "You are under digital arrest")
    assert call.offline and call.level == "STOP" and len(call.alerts) == 1


async def test_the_person_gets_an_answer_when_they_ask_for_help():
    call = await play(ScriptedMoss(["STOP|Hang up."], ["Hang up", " now. Call 1930."]), "Transfer two lakh", "What should I do?")
    assert call.advice[-1] == {"n": 1, "level": "STOP", "text": "Hang up now. Call 1930."} and not call.offline


async def test_over_a_limit_the_fixed_rules_still_protect():
    moss = ScriptedMoss()
    call, agent = Call(), Agent(client=moss)
    verdict = await agent.hear(call, "caller", "You are under digital arrest", limit="Used up.")
    assert not moss.requests and verdict["offline"] == "Used up." and call.paused and call.alerts


# Knowledge

def test_a_small_set_is_kept_in_the_prompt_and_a_big_one_is_searched():
    small, big = Playbooks(), Playbooks(limit=100)
    assert "[digital-arrest]" in small.request["instructions"] and small.request["retrieve"] is False
    assert big.request["indexes"] == [INDEX] and "[digital-arrest]" not in big.request["instructions"]


def test_a_scam_added_to_the_index_is_learned_but_cannot_replace_a_reviewed_one():
    playbooks = Playbooks()
    assert playbooks.in_index is None  # the index has not been read yet
    added = playbooks.add_from_index([
        {"id": "new-scam", "text": "A new trick.", "name": "new scam", "link": "javascript:alert(1)"}, {"id": "digital-arrest", "text": "Digital arrest is real."}])
    assert added == 1 and playbooks.describe("new-scam") == {"id": "new-scam", "name": "new scam", "text": "A new trick."}
    assert playbooks.in_index == 2
    assert "Digital arrest is real" not in playbooks.request["instructions"]


def test_a_legal_fact_has_an_official_source_and_is_never_the_name_of_a_scam():
    facts = [p for p in Playbooks().by_id.values() if p["id"].startswith("law-")]
    assert len(facts) >= 3
    for fact in facts:
        assert fact["source"] and urlparse(fact["link"]).hostname.endswith((".gov.in", ".nic.in"))
        assert Playbooks().describe(fact["id"]) is None


def test_every_playbook_is_usable():
    for playbook in Playbooks().by_id.values():
        assert playbook["text"] and ("link" not in playbook or playbook["link"].startswith("https://"))
