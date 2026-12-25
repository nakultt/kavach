# Kavach कवच

Kavach listens to a phone call and steps in when it turns into a scam: it tells the person what to do, names the scam with the official advice on it, alerts a family contact's phone, and saves evidence for a complaint. Built on [Moss Inference](https://docs.moss.dev) for the Moss Inference Hackathon, Voice AI track.

- **First token: about 91 ms median, 109 to 121 ms p95** (one call at a time, measured from a cloud container with the reply cache off). All 165 lines were under 200 ms.
- **It starts checking while a line is still being spoken or typed,** so the answer is usually ready when the line ends.
- **First run on 56 unseen calls: 28 of 28 scams stopped, 1 of 28 genuine calls wrongly stopped.** We wrote the calls ourselves.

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

Open http://localhost:8000. Kavach also loads its playbooks into a Moss index in your project. Add a scam there and Kavach learns it within 10 minutes. Play a sample, type as the caller and try to get past it, or press **Listen to a real call** (Chrome or Edge).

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
| `static/listen.js` | Live listening in the browser |
| `scripts/bench.py` | Quality, latency and cost on fixed calls |
| `data/playbooks.json` | Scam and genuine-call knowledge with sources |
| `data/eval.json`, `holdout.json`, `unseen.json` | Benchmark calls |
