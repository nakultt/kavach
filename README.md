# Kavach कवच

Kavach listens to a phone call and steps in when it turns into a scam: it tells the person what to do, names the scam with the official advice on it, alerts a family contact's phone, and saves evidence for a complaint. Built on [Moss Inference](https://docs.moss.dev) for the Moss Inference Hackathon, Voice AI track.

- **First token: about 91 ms median, 109 to 121 ms p95** (one call at a time, measured from a cloud container with the reply cache off). All 165 lines were under 200 ms.
- **From a laptop in India: 87 to 97 ms median** on the three sample calls played in the page, 101 ms median and 132 ms p95 on the 25 benchmark calls (125 of 125 lines under 200 ms).
- **It starts checking while a line is still being spoken or typed,** so the answer is usually ready when the line ends.
- **First run on 56 unseen calls: 28 of 28 scams stopped, 1 of 28 genuine calls wrongly stopped.** We wrote the calls ourselves.
- **It speaks with [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M), inside its own server.** The opening warning is a ready-made clip that starts at once, while Kokoro prepares the advice for this call.

Design, measurements and limits are in [docs/PRD.md](docs/PRD.md).

## Run it

You need Python 3.11 or later and a free key from the [Moss portal](https://portal.usemoss.dev).

```bash
python -m venv .venv
```

```bash
.venv/bin/pip install -r requirements-dev.txt
```

Copy `.env.example` to `.env`, fill in the two Moss values, then:

```bash
set -a; . ./.env; set +a; .venv/bin/python main.py
```

Open http://localhost:8000. Kavach also loads its playbooks into a Moss index in your project. Add a scam there and Kavach learns it within 10 minutes. Pick a sample call, type as the caller and try to get past it, or press **Or try it with your own voice** (Chrome or Edge). The first start fetches the Kokoro model once (92 MB). Until it is ready, the ready-made clips play and the browser's voice reads the rest.

On Windows PowerShell, after filling in `.env`:

```powershell
.venv\Scripts\pip install -r requirements.txt
```

```powershell
.venv\Scripts\uvicorn app.main:app --port 8000 --env-file .env
```

## Put it online

Any host that runs one Python process works. It starts with `python main.py`, reads the port from `PORT`, and keeps linked phones in `DATA_DIR`. Set `MOSS_PROJECT_ID`, `MOSS_PROJECT_KEY` and `KAVACH_URL` in the host's settings, never in the code. Phone alerts and the microphone need https.

It must run as a single process, because calls live in memory. A public demo spends your Moss credits: `KAVACH_DAILY_REQUESTS` (default 3000) caps it per day. A five-line call costs about $0.001. Over the limit, the fixed rules still watch a call that is under way, and the page says so. After you deploy, open `/api/visitor`: it must show your own address, or set `KAVACH_PROXIES` as `.env.example` explains.

With Kokoro loaded, the server used about 480 MB of memory on our laptop. On a very small host, set `KAVACH_VOICE=off`: the ready-made clips still play, and the browser's voice reads the rest.

## What made the first token faster

Measured from a laptop in India on 25 Dec 2026, one change at a time.

| Change | Before | After |
| --- | --- | --- |
| End the fixed prompt just after one of Moss's 64-token cache blocks, so that a line rarely needs two blocks. First line of a call, median | 114 ms | 89 ms |
| Keep the connection open during pauses. The SDK drops it after 5 idle seconds. First token after 15 to 50 idle seconds | 251 to 281 ms | 98 to 113 ms |
| Start checking a sample call mid-sentence, as live listening does. Median and p95 | 97 and 128 ms | 91 and 116 ms |

After the first change, all 89 test calls were run again: 45 of 45 scams stopped in time and named correctly, 0 of 44 genuine calls stopped, and 2 of 44 got a "be careful" note (1 before). Answers vary a little: a later run of 25 of these calls named 12 of 13 scams correctly.

## Check it

```bash
.venv/bin/python -m pytest -q
```

```bash
node --test tests/listen.test.mjs
```

```bash
.venv/bin/python scripts/bench.py
```

The tests need no key. The benchmark makes real Moss requests: 25 calls, about 25 seconds, about $0.03. Add `--set unseen --parallel 4`, `--unlabelled` or `--knowledge search` to compare.

## Where things are

| Path | What |
| --- | --- |
| `app/agent.py` | The voice lane and the action lane |
| `app/prompts.py` | Both prompts and the tool definitions |
| `app/calls.py` | Call state, tool rules, complaint draft |
| `app/knowledge.py` | The playbooks: prompt cache, Moss index, search |
| `app/family.py` | The family link and phone alerts |
| `app/tripwire.py` | Fixed rules used when Moss is unreachable |
| `app/voice.py` | Kavach's voice: Kokoro in this server |
| `static/listen.js` | Live listening in the browser |
| `static/speech.js` | Everything the page says or plays |
| `static/voice/` | Ready-made clips, made by `scripts/make_clips.py` |
| `scripts/bench.py` | Quality, latency and cost on fixed calls |
| `data/playbooks.json` | Scam and genuine-call knowledge with sources |
| `data/eval.json`, `holdout.json`, `unseen.json` | Benchmark calls |
