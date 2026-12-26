"""The family contact: one lasting link per family, live pages, and alerts that reach a phone with the page closed."""

import asyncio
import base64
import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

import requests
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from py_vapid import Vapid02, VapidException
from pywebpush import WebPushException, webpush

from .calls import Call

log = logging.getLogger("kavach")

ID = re.compile(r"[A-Za-z0-9_-]{22}")  # 128 random bits made in the browser: knowing the link is the permission
# Browsers hand us the address to push to. Only the real push services are allowed, so nobody can aim us elsewhere.
# The pattern leaves out "@" and "\\", which different programs read as different hosts.
PUSH_HOSTS = ("fcm.googleapis.com", "push.services.mozilla.com", "notify.windows.com", "push.apple.com")
PUSH_ADDRESS = re.compile(r"https://([a-z0-9.-]+)/[A-Za-z0-9._~:/?=&%+-]*")
PHONES_PER_FAMILY = 3
MAX_FAMILIES = 2000
RETRIES = (1, 4, 10)  # seconds before each new try of an alert that did not get through


@dataclass
class Family:
    id: str
    call: Call | None = None
    practice: Call | None = None  # a call with the AI caller. The family pages only learn that there is one
    listeners: set = field(default_factory=set)  # open family pages

    def showing(self) -> dict:
        """What a family page shows now. Practice never hides an alert."""
        if self.practice and not (self.call and self.call.alerts):
            return {"type": "practice"}
        return {"type": "snapshot", **self.call.snapshot()} if self.call else {"type": "waiting"}

    def set_practice(self, call: Call | None) -> None:
        before = self.showing()["type"]
        self.practice = call
        if call and self.call and not self.call.alerts:
            self.call = None  # they have moved on from it; an alert would still bring it back
        now = self.showing()
        if now["type"] != before:
            self.publish(now.pop("type"), **now)

    def publish(self, event: str, /, **data) -> None:
        for queue in self.listeners:
            queue.put_nowait({"type": event, **data})


def is_push_address(url: str) -> bool:
    match = PUSH_ADDRESS.fullmatch(url)
    return bool(match) and any(match[1] == host or match[1].endswith("." + host) for host in PUSH_HOSTS)


class Phones:
    """Phones that asked for alerts. This is the only thing Kavach writes to disk, and it holds nothing from a call."""

    def __init__(self, folder: Path, contact: str = "https://example.com"):
        folder.mkdir(parents=True, exist_ok=True)
        self.contact = contact
        # Separate threads, so that phones being linked can never hold up an alert.
        self._threads, self._test_threads = ThreadPoolExecutor(16), ThreadPoolExecutor(4)
        self.file, self.key = folder / "phones.json", folder / "push_key.pem"
        self.saved: dict[str, list[dict]] = json.loads(self.file.read_text()) if self.file.exists() else {}
        if not self.key.exists():
            fresh = Vapid02()
            fresh.generate_keys()
            fresh.save_key(str(self.key))
            self.key.chmod(0o600)
        point = Vapid02.from_file(str(self.key)).public_key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
        self.public_key = base64.urlsafe_b64encode(point).rstrip(b"=").decode()

    def _save(self) -> None:
        part = self.file.with_suffix(".part")
        part.write_text(json.dumps(self.saved))
        part.replace(self.file)

    def count(self, family_id: str) -> int:
        return len(self.saved.get(family_id, []))

    async def link(self, family_id: str, phone: dict) -> bool:
        """Link a phone once a test alert to it was accepted. False if it was not. A linked phone is left as it is."""
        linked = self.saved.get(family_id, [])
        if any(p["endpoint"] == phone["endpoint"] for p in linked):
            return True
        if len(linked) >= PHONES_PER_FAMILY:
            raise ValueError(f"{PHONES_PER_FAMILY} phones are linked already. Turn alerts off on one of them first.")
        if not linked and len(self.saved) >= MAX_FAMILIES:
            raise ValueError("This demo cannot link more phones.")
        body = self._body(family_id, "Kavach can reach this phone", "You will be alerted if a scam call starts.")
        if await asyncio.get_running_loop().run_in_executor(self._test_threads, self._send, phone, body) != "sent":
            return False
        self.saved.setdefault(family_id, []).append(phone)
        self._save()
        return True

    def remove(self, family_id: str, endpoint: str) -> None:
        left = [p for p in self.saved.get(family_id, []) if p["endpoint"] != endpoint]
        if left:
            self.saved[family_id] = left
        else:
            self.saved.pop(family_id, None)
        self._save()

    @staticmethod
    def _body(family_id: str, title: str, text: str) -> str:
        return json.dumps({"title": title, "text": text, "url": f"/family/{family_id}"})

    async def send(self, family_id: str, title: str, text: str) -> int:
        """Push one message to every phone of a family, trying again when a push service is busy.
        Returns how many phones it was accepted for."""
        body, sent = self._body(family_id, title, text), 0
        waiting = list(self.saved.get(family_id, []))
        for pause in (0, *RETRIES):
            if not waiting:
                break
            await asyncio.sleep(pause)
            loop = asyncio.get_running_loop()
            results = await asyncio.gather(*(loop.run_in_executor(self._threads, self._send, p, body) for p in waiting))
            for phone, result in zip(waiting, results):
                if result == "gone":
                    self.remove(family_id, phone["endpoint"])
            sent += results.count("sent")
            waiting = [phone for phone, result in zip(waiting, results) if result == "failed"]
        return sent

    def _send(self, phone: dict, body: str) -> str:
        try:
            with requests.Session() as session:
                session.max_redirects = 0  # a push service never sends us elsewhere
                webpush(phone, body, vapid_private_key=str(self.key), vapid_claims={"sub": self.contact},
                        ttl=600, timeout=5, headers={"urgency": "high"}, requests_session=session)
            return "sent"
        except WebPushException as error:
            status = error.response.status_code if error.response is not None else None
            log.warning("Push refused: %s", status)
            return "gone" if status in (404, 410) else "failed"
        except (requests.RequestException, VapidException, ValueError) as error:
            log.warning("Push failed: %s", type(error).__name__)
            return "failed"
