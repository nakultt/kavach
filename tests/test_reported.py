"""The test calls that are based on published reports: every one can be traced, and none names a victim."""

import json
import re
from pathlib import Path

from app.knowledge import Playbooks

DATA = Path(__file__).parent.parent / "data"
read = lambda name: json.loads((DATA / f"{name}.json").read_text(encoding="utf-8"))


def test_every_reported_call_has_a_source_and_a_fair_expectation():
    calls = read("reported")
    assert sum(c["scam"] for c in calls) >= 10 and sum(not c["scam"] for c in calls) >= 5
    for call in calls:
        came_from = call["from"]
        assert came_from["what"] and came_from["source"] and came_from["link"].startswith("https://"), call["id"]
        if call["scam"]:
            assert call["lines"][call["stop_by"] - 1][0] == "caller", call["id"]  # the line with the harmful demand
            assert all(Playbooks().describe(kind) for kind in call["kind"]), call["id"]


def test_no_reported_call_holds_a_number_or_an_address_that_could_be_real():
    for call in read("reported"):
        for speaker, text in call["lines"]:
            assert speaker in ("caller", "person") and 1 <= len(text) <= 400, call["id"]
            assert not re.search(r"\d{5,}|@|https?:|www\.", text), call["id"]


def test_no_two_test_calls_share_a_name():
    names = [call["id"] for name in ("eval", "holdout", "unseen", "reported") for call in read(name)]
    assert len(names) == len(set(names))
