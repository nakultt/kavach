"""The family link: one link for every call, and alerts that really reach a phone."""

import asyncio
import base64
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import http_ece
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient

from app import main
from app.agent import Agent
from app.family import Phones, is_push_address
from standin import ScriptedMoss

FAMILY = "A" * 22
b64 = lambda raw: base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


@pytest.fixture
def web(tmp_path, monkeypatch):
    for name in ("MOSS_PROJECT_ID", "MOSS_PROJECT_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    main.calls.clear(), main.families.clear(), main.today.update(date="")
    with TestClient(main.app) as client:
        yield client


class QuietAgent:
    timings = []
    drop_draft = staticmethod(lambda call: None)

    class client:
        @staticmethod
        async def close():
            pass

    async def warm_up(self):
        pass

    @staticmethod
    def start_early(*_):
        return True


class PushService(BaseHTTPRequestHandler):
    status, received = [201], []  # the last status is repeated

    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"]))
        self.received.append((self.headers, body))
        self.send_response(self.status.pop(0) if len(self.status) > 1 else self.status[0])
        self.send_header("location", "http://127.0.0.1:9/inside")
        self.end_headers()

    def log_message(self, *_):
        pass


@pytest.fixture
def phone():
    """A stand-in push service and a phone that can decrypt what it is sent."""
    PushService.status, PushService.received = [201], []
    server = HTTPServer(("127.0.0.1", 0), PushService)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    key, secret = ec.generate_private_key(ec.SECP256R1()), os.urandom(16)
    point = key.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    yield {"endpoint": f"http://127.0.0.1:{server.server_port}/push", "keys": {"p256dh": b64(point), "auth": b64(secret)}}, key, secret
    server.shutdown()


@pytest.fixture(autouse=True)
def quick_retries(monkeypatch):
    monkeypatch.setattr("app.family.RETRIES", (0.01, 0.01))


async def test_an_alert_arrives_encrypted_and_readable_only_by_the_phone(tmp_path, phone):
    address, key, secret = phone
    phones = Phones(tmp_path)
    assert await phones.link(FAMILY, address)
    assert await phones.send(FAMILY, "Possible scam call", "Your mother is being asked to pay.") == 1
    headers, body = PushService.received[1]
    assert b"mother" not in body and headers["urgency"] == "high" and headers["Authorization"].startswith("vapid ")
    shown = json.loads(http_ece.decrypt(body, private_key=key, auth_secret=secret, version="aes128gcm"))
    assert shown == {"title": "Possible scam call", "text": "Your mother is being asked to pay.", "url": f"/family/{FAMILY}"}


async def test_only_a_phone_that_took_the_test_alert_is_linked(tmp_path, phone):
    phones, PushService.status = Phones(tmp_path), [400]
    assert not await phones.link(FAMILY, phone[0]) and phones.count(FAMILY) == 0


async def test_a_linked_phone_is_confirmed_without_another_test_alert(tmp_path, phone):
    phones = Phones(tmp_path)
    assert await phones.link(FAMILY, phone[0]) and await phones.link(FAMILY, phone[0])
    assert phones.count(FAMILY) == len(PushService.received) == 1


async def test_a_fourth_phone_does_not_push_out_another_one(tmp_path, phone):
    phones = Phones(tmp_path)
    for n in range(3):
        await phones.link(FAMILY, {**phone[0], "endpoint": f"{phone[0]['endpoint']}/{n}"})
    with pytest.raises(ValueError):
        await phones.link(FAMILY, phone[0])
    assert phones.count(FAMILY) == 3


async def test_a_phone_that_turned_alerts_off_is_forgotten(tmp_path, phone):
    phones = Phones(tmp_path)
    await phones.link(FAMILY, phone[0])
    PushService.status = [410]
    assert await phones.send(FAMILY, "a", "b") == 0 and phones.count(FAMILY) == 0


async def test_an_alert_is_tried_again_when_the_push_service_is_busy(tmp_path, phone):
    phones = Phones(tmp_path)
    await phones.link(FAMILY, phone[0])
    PushService.status = [503, 503, 201]
    assert await phones.send(FAMILY, "a", "b") == 1


@pytest.mark.parametrize("status", [503, 302])
async def test_a_failing_push_service_does_not_break_the_call(tmp_path, phone, status):
    phones = Phones(tmp_path)
    await phones.link(FAMILY, phone[0])
    PushService.status = [status]
    assert await phones.send(FAMILY, "a", "b") == 0 and phones.count(FAMILY) == 1


async def test_linked_phones_survive_a_restart(tmp_path, phone):
    first = Phones(tmp_path)
    await first.link(FAMILY, phone[0])
    again = Phones(tmp_path)
    assert again.count(FAMILY) == 1 and again.public_key == first.public_key


@pytest.mark.parametrize("url, allowed", [
    ("https://fcm.googleapis.com/fcm/send/abc", True),
    ("https://updates.push.services.mozilla.com/wpush/v2/abc", True),
    ("https://wns2-pn1p.notify.windows.com/w/?token=abc", True),
    ("http://fcm.googleapis.com/abc", False),
    ("https://evil.example\\@fcm.googleapis.com/abc", False),
    ("https://evil.example@fcm.googleapis.com/abc", False),
    ("https://fcm.googleapis.com.evil.example/abc", False),
    ("https://evilpush.apple.com.example/abc", False),
    ("https://notfcm.googleapis.com/abc", False),
    ("http://169.254.169.254/latest/meta-data", False),
    ("https://localhost/abc", False),
])
def test_only_real_push_services_are_contacted(url, allowed):
    assert is_push_address(url) is allowed


def test_calls_need_a_moss_key(web):
    reply = web.post("/api/calls")
    assert reply.status_code == 503 and "MOSS_PROJECT_ID" in reply.json()["detail"]


def test_one_family_link_covers_every_call(web):
    main.app.state.agent = QuietAgent()
    first = web.post("/api/calls", json={"family": FAMILY}).json()["id"]
    second = web.post("/api/calls", json={"family": FAMILY}).json()["id"]
    assert first != second and main.families[FAMILY].call.id == second


def test_bad_input_is_refused(web):
    main.app.state.agent = QuietAgent()
    assert web.post("/api/calls", json={"family": "../etc"}).status_code == 422
    assert web.get("/family/short").status_code == 404
    bad = {"endpoint": "http://169.254.169.254/", "keys": {"p256dh": "x", "auth": "y"}}
    assert web.post(f"/api/family/{FAMILY}/phone", json=bad).status_code == 422


def test_over_the_visitor_limit_a_call_is_still_watched(web, monkeypatch):
    main.app.state.agent = Agent(client=ScriptedMoss(["SAFE"]))
    monkeypatch.setattr(main, "VISITOR_REQUESTS", 2)  # the start of the call counts as one
    call = web.post("/api/calls").json()["id"]
    say = lambda text: web.post(f"/api/calls/{call}/lines", json={"speaker": "unknown", "text": text}).json()
    assert "offline" not in say("Hello")
    assert say("You are under digital arrest")["level"] == "STOP"
    assert web.get(f"/api/calls/{call}").json()["offline"] == main.USED_UP
    assert web.post("/api/calls").status_code == 429


def test_early_starts_leave_room_for_the_lines(web, monkeypatch):
    main.app.state.agent = QuietAgent()
    monkeypatch.setattr(main, "VISITOR_REQUESTS", 10)
    call = web.post("/api/calls").json()["id"]
    started = [web.post(f"/api/calls/{call}/draft", json={"speaker": "caller", "text": "hi"}).json()["started"] for _ in range(8)]
    assert started == [True] * 5 + [False] * 3


def test_a_visitor_cannot_pose_as_someone_else(web):
    seen = lambda forwarded: web.get("/api/visitor", headers={"x-forwarded-for": forwarded}).json()["address"]
    assert seen("1.1.1.1, 9.9.9.9") == seen("2.2.2.2, 9.9.9.9") == "9.9.9.9"


def test_pages_and_qr_code(web):
    assert web.get("/").status_code == web.get(f"/family/{FAMILY}").status_code == 200
    assert web.get("/sw.js").headers["content-type"].startswith("text/javascript")
    code = web.get(f"/api/family/{FAMILY}/qr.svg")
    assert code.headers["content-type"] == "image/svg+xml" and b"<svg" in code.content


async def test_an_alert_reports_who_was_reached(tmp_path):
    main.app.state.phones = Phones(tmp_path)
    family = main.Family(FAMILY)
    call = main.Call(level="STOP", family=family)
    family.call, seen = call, asyncio.Queue()
    call.listeners.add(seen)
    assert main.alert_family(call)("Call now") == 0
    assert await asyncio.wait_for(seen.get(), 2) == {"type": "delivery", "pages": 0, "phones": 0, "linked": 0}


async def test_an_alert_reaches_the_family_page_even_if_it_shows_a_newer_call(tmp_path):
    main.app.state.phones = Phones(tmp_path)
    family, page = main.Family(FAMILY), asyncio.Queue()
    family.listeners.add(page)
    older, newer = main.Call(level="STOP", family=family), main.Call(family=family)
    family.call, older.on_alert = newer, main.alert_family(older)
    main.Agent._protect(older)
    shown = await asyncio.wait_for(page.get(), 2)
    assert shown["type"] == "snapshot" and shown["id"] == older.id and shown["alerts"]
