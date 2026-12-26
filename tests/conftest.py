"""What every test file shares: a server without keys or voices, and a phone that can receive alerts."""

import base64
import os
import threading
from http.server import HTTPServer

import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient

os.environ["KAVACH_VOICE"] = "off"  # the tests never fetch the voice model

from app import main  # noqa: E402
from standin import PushService  # noqa: E402

b64 = lambda raw: base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


@pytest.fixture
def web(tmp_path, monkeypatch):
    for name in ("MOSS_PROJECT_ID", "MOSS_PROJECT_KEY", "ANTHROPIC_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    main.calls.clear(), main.families.clear(), main.today.update(date="")
    with TestClient(main.app) as client:
        yield client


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
