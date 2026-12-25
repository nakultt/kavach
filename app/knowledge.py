"""What Kavach knows about scams.

The playbooks live in a Moss index, so a new scam can be added there and every running copy picks it up in minutes.
A small set is kept in the prompt, where Moss's prefix cache holds it: the first word comes sooner, it costs less,
and it works in any script. A set too big for that is searched by Moss inside each request instead."""

import asyncio
import json
import logging
import os
from pathlib import Path

from moss import DocumentInfo, MossClient, MutationOptions

from .prompts import VOICE

log = logging.getLogger("kavach")
INDEX = os.environ.get("KAVACH_INDEX", "kavach-playbooks")
FILE = Path(__file__).parent.parent / "data" / "playbooks.json"
PROMPT_LIMIT = 24_000  # characters of playbooks to keep in the prompt; above this, Moss searches the index
REFRESH = 600  # seconds between looks for new playbooks in the index
DETAILS = ("name", "source", "link")
# Moss caches a prompt in blocks of 64 tokens, and a line with more than 64 uncached tokens took about 25 ms longer.
# This sentence repeats the rule that matters most, and its length makes the prompt end just after a full block.
# After a change to the prompt or the playbooks, look at "lines_over_one_block" in scripts/bench.py: it should stay low.
CLOSING = "Now judge each line of the call. Reply with exactly one line, in one of the three forms above."


class Playbooks:
    def __init__(self, docs: list[dict] | None = None, limit: int = PROMPT_LIMIT):
        self.limit = limit
        self.reviewed = json.loads(FILE.read_text(encoding="utf-8")) if docs is None else docs
        self._use(self.reviewed)

    def _use(self, docs: list[dict]) -> None:
        self.by_id = {d["id"]: d for d in docs}
        self.text = "\n".join(f"- [{d['id']}] {d['text']}" for d in docs)

    def add_from_index(self, docs: list[dict]) -> int:
        """Add playbooks that exist only in the index. For the others, the reviewed file wins."""
        known = {d["id"] for d in self.reviewed}
        extra = sorted((dict(d) for d in docs if d["id"] not in known), key=lambda d: d["id"])
        for playbook in extra:
            if not playbook.get("link", "").startswith("https://"):
                playbook.pop("link", None)  # it is shown as a link, so nothing but a web page may pass
        self._use([*self.reviewed, *extra])
        return len(extra)

    @property
    def request(self) -> dict:
        """The part of a Moss request that carries this knowledge."""
        if not self.by_id:
            return {"instructions": VOICE, "retrieve": False}
        if len(self.text) <= self.limit:
            return {"instructions": f"{VOICE}\n\nPlaybooks:\n{self.text}\n\n{CLOSING}", "retrieve": False}
        return {"instructions": VOICE, "indexes": [INDEX]}

    def describe(self, playbook_id: str) -> dict | None:
        """Name and official source of a scam, or None if the model gave an id that is not a known scam."""
        found = self.by_id.get(playbook_id)
        return {key: found[key] for key in ("id", *DETAILS) if key in found} if found and "name" in found else None


async def publish(client: MossClient | None = None) -> int:
    """Load data/playbooks.json into the Moss index. Returns the number of playbooks in the index."""
    client = client or MossClient(os.environ["MOSS_PROJECT_ID"], os.environ["MOSS_PROJECT_KEY"])
    docs = [
        DocumentInfo(id=d["id"], text=d["text"], metadata={k: d[k] for k in DETAILS if k in d})
        for d in json.loads(FILE.read_text(encoding="utf-8"))
    ]
    if INDEX in {index.name for index in await client.list_indexes()}:
        await client.add_docs(INDEX, docs, MutationOptions(upsert=True))
    else:
        await client.create_index(INDEX, docs)
    for _ in range(90):
        info = await client.get_index(INDEX)
        if info.status.lower() == "ready":
            return info.doc_count
        await asyncio.sleep(2)
    raise TimeoutError(f"The Moss index {INDEX} is still {info.status}")


async def stay_current(playbooks: Playbooks) -> None:
    """Publish this release's playbooks, then keep picking up scams that are added to the index later."""
    client = MossClient(os.environ["MOSS_PROJECT_ID"], os.environ["MOSS_PROJECT_KEY"])
    published = False
    while True:
        try:
            if not published:
                log.info("Playbooks in the index: %s", await publish(client))
                published = True
            docs = [{"id": d.id, "text": d.text, **(d.metadata or {})} for d in await client.get_docs(INDEX)]
            log.info("Playbooks found only in the index: %s", playbooks.add_from_index(docs))
        except Exception as error:  # the index client raises several types; Kavach keeps the playbooks it has
            log.warning("Could not reach the playbook index: %s", type(error).__name__)
        await asyncio.sleep(REFRESH)
