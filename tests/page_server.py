"""The real server with a scripted Moss, for tests/page.test.mjs. It needs no key, no network and no voice model.

What the person types steers the call: after "SAY ..." the AI caller says the rest. The fake police caller never answers.
Kavach answers STOP to a line with "OTP now", forgets the bar on a line with "odd", and is out of reach on one with "down"."""

import asyncio
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
for name in [name for name in os.environ if name.startswith(("MOSS", "KAVACH"))]:
    del os.environ[name]
os.environ.update(KAVACH_VOICE="off", DATA_DIR=tempfile.mkdtemp())

import uvicorn  # noqa: E402
from moss.inference import InferenceError, Response, ResponseUsage  # noqa: E402

from app import main  # noqa: E402
from app.agent import Agent  # noqa: E402
from standin import Stream  # noqa: E402


class Moss:
    def __init__(self):
        self.responses = self

    async def close(self):
        pass

    async def create(self, **request):
        if not request.get("stream"):
            return Response(usage=ResponseUsage(input_tokens=10, output_tokens=1))
        await asyncio.sleep(0.02)
        heard, role = request["input"][-1]["content"], request.get("instructions", "")
        if role.startswith("You are an actor"):
            if "Vikram Rathore" in role:
                raise InferenceError("down", type="server_error")
            return Stream([heard.split("SAY ")[1] if "SAY " in heard else "Is this the account holder?"])
        if "down" in heard:
            raise InferenceError("down", type="server_error")
        return Stream(["STOP|Hang up now.|otp-request" if "OTP now" in heard else "STOP: Hang up now." if "odd" in heard else "SAFE"])


async def serve():
    server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=0, log_level="critical"))
    serving = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.02)
    main.app.state.agent = Agent(client=Moss())
    main.app.state.agent.playbooks.in_index = 39
    print(server.servers[0].sockets[0].getsockname()[1], flush=True)  # the test reads the port
    await serving


asyncio.run(serve())
