# Kavach कवच

Kavach listens to a phone call and steps in when it turns into a scam: it tells the person what to do, names the scam with the official advice on it, alerts a family contact's phone, and saves evidence for a complaint. Built on [Moss Inference](https://docs.moss.dev) for the Moss Inference Hackathon, Voice AI track.

- **Talk to it.** Press **Start live call** and an AI caller phones you: fake police, a fake bank, a real bank, or a surprise. Answer by voice or by typing. Kavach cuts in when the call turns into a scam.
- **Measure it yourself.** **Run the speed test** on the first page sends ten lines to Moss and shows the time to the first token of each one.
- **See what it does and why.** During a call the page lists every tool that Moss used, draws the alert on the family contact's phone, and shows which playbook from our Moss index matched.
- **First token: about 91 ms median, 109 to 121 ms p95** (one call at a time, measured from a cloud container on 25 Dec 2026, with the reply cache off). All 165 lines were under 200 ms.
- **From a laptop in India: 91 and 96 ms median, 101 and 114 ms p95** on the 25 benchmark calls (two runs on 26 Dec 2026). Of 250 lines, 225 were under our own target of 100 ms, and all were under 200 ms.
- **It starts checking while a line is still being spoken or typed,** so the answer is usually ready when the line ends.
- **First run on 56 unseen calls that we wrote: 28 of 28 scams stopped, 1 of 28 genuine calls wrongly stopped.**
- **First run on 15 calls based on published cases: 9 of 10 scams stopped, 1 of 5 genuine calls wrongly stopped.** The cases are named in `data/reported.json`.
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

Open http://localhost:8000. Kavach also loads its playbooks into a Moss index in your project. Add a scam there and Kavach learns it within 10 minutes. Press **Start live call** to talk to an AI caller. On the side you can also play a sample call, let Kavach **listen to a real call** on speaker (Chrome or Edge), or **play the scammer** and try to get past it. The page and live listening are in English. The first start fetches the Kokoro model once (94 MB). Until it is ready, the ready-made clips play and the browser's voice reads the rest.

On Windows PowerShell, after filling in `.env`:

```powershell
.venv\Scripts\pip install -r requirements.txt
```

```powershell
.venv\Scripts\uvicorn app.main:app --port 8000 --env-file .env
```

## The live call

You know that the caller is an AI. You do not know whether it is a scammer: a surprise caller is genuine half of the time. At the end the page says who it was and at which sentence Kavach stepped in, also when Kavach got it wrong.

- **Moss plays the caller too,** in requests of its own with a prompt of its own (`app/practice.py`). The part that judges the call is not told that the caller is an AI, or whom it plays.
- **It is a demo, not evidence.** The same model plays the caller and judges it. How well Kavach works is measured with the fixed calls below.
- **The caller answers about half a second after your last word:** 0.52 to 0.55 seconds in nine turns (laptop, scripted speech recogniser, three calls on 26 Dec 2026). Before, it was 1.0 to 2.1 seconds. Half a second is the shortest wait that we allow, in case you go on. If your answer sounds unfinished, as in "I have only one card and", it waits longer: 1.4 seconds in one turn.
- **How it answers so soon.** Moss starts on the reply 0.25 seconds after your last word. The reply begins with a word such as "Listen,", whose sound Kokoro made when the server started, and the rest of the sentence is made while you hear that word. Your microphone stays on until the voice starts, so you can still go on.
- **It says that it is an AI** when you ask, and stops at once when you say that you are scared or want to stop.
- **It never repeats a number that you say,** and never gives a phone number. The prompt forbids it, and code removes any that slips through.
- **Nobody is alerted.** The family page only says that a practice call is going on, and shows nothing of it. The page only draws what the family contact's phone would show, and the complaint draft says at both ends that it is an example. The page asks you to use made-up details only.

A real microphone has been tried in one short call only. Long answers and loud rooms are not tested yet.

## Put it online

Any host that runs one Python process works. It starts with `python main.py`, reads the port from `PORT`, and keeps linked phones in `DATA_DIR`. Set `MOSS_PROJECT_ID`, `MOSS_PROJECT_KEY` and `KAVACH_URL` in the host's settings, never in the code. Phone alerts and the microphone need https.

It must run as a single process, because calls live in memory. A public demo spends your Moss credits: `KAVACH_DAILY_REQUESTS` (default 3000) caps it per day. A five-line call costs about $0.002, and a live call of ten turns $0.010 to $0.015 (one run each with a real and a fake caller). One speed test costs about $0.004 (estimate). Over the limit, the fixed rules still watch a call that is under way, and the page says so. After you deploy, open `/api/visitor`: it must show your own address, or set `KAVACH_PROXIES` as `.env.example` explains.

With Kokoro loaded, the server used about 490 MB of memory on our laptop, and a short sentence took 0.5 seconds with 6 threads, 0.9 with 2 and 1.4 with 1. On a small host, set `KAVACH_VOICE=off` before the first start. The server then needs about 90 MB, the ready-made clips still play, and the browser's voice reads the rest and plays the AI caller.

## What made the first token faster

Measured from a laptop in India on 25 and 26 Dec 2026, one change at a time.

| Change | Before | After |
| --- | --- | --- |
| End the fixed prompt just after one of Moss's 64-token cache blocks, so that a line rarely needs two blocks. First line of a call, median | 114 ms | 89 ms |
| Keep the connection open during pauses. The SDK drops it after 5 idle seconds. First token after 15 to 50 idle seconds | 251 to 281 ms | 98 to 113 ms |
| Start checking a sample call mid-sentence. Median and p95. Replaced by the next change on 26 Dec | 97 and 128 ms | 91 and 116 ms |
| Read ahead in the pause between two lines: load the call so far into Moss's cache, and fill up its last 64-token block with a reminder of Kavach's own rules. The next line then needs one new block. 25 benchmark calls, median and p95 | 101 and 132 ms | 101 and 104 ms |

Reading ahead costs one small extra request for each line: a five-line call went from $0.0010 to $0.0016. The base speed changes during the day: two later runs of the same calls gave 91 and 101 ms, and 96 and 114 ms.

After the last change, all 104 test calls were run once more in each way. All of them have now been used for tuning, and answers vary a little from run to run.

| All 104 calls, newest version, one run each | With speaker labels | One microphone, no labels |
| --- | --- | --- |
| Scams stopped in time | 55 of 55 | 55 of 55 |
| Scams named correctly | 53 of 55 | 54 of 55 |
| Genuine calls wrongly stopped | 0 of 49 | 0 of 49 |
| Genuine calls with a "be careful" note | 3 of 49 | 2 of 49 |

## Check it

```bash
.venv/bin/python -m pytest -q
```

```bash
node --test tests/listen.test.mjs tests/practice.test.mjs tests/speech.test.mjs tests/page.test.mjs
```

```bash
.venv/bin/python scripts/bench.py
```

The tests need no key. The last one opens the real page in a hidden Edge or Chrome, and is skipped if there is none. The benchmark makes real Moss requests: 25 calls, about 2 minutes, about $0.05. It waits 0.4 seconds between two lines, because Kavach uses the pause; `--pause 0` turns this off. Add `--set reported`, `--set unseen --parallel 4`, `--unlabelled` or `--knowledge search` to compare.

## Where things are

| Path | What |
| --- | --- |
| `app/agent.py` | The voice lane and the action lane |
| `app/prompts.py` | Both prompts and the tool definitions |
| `app/calls.py` | Call state, tool rules, complaint draft |
| `app/knowledge.py` | The playbooks: prompt cache, Moss index, search |
| `app/family.py` | The family link and phone alerts |
| `app/tripwire.py` | Fixed rules used when Moss is unreachable |
| `app/practice.py` | The AI caller of the live call |
| `app/voice.py` | Kokoro in this server: Kavach's voice and the AI caller's |
| `static/listen.js` | Live listening in the browser |
| `static/practice.js` | Whose turn it is in a live call |
| `static/speech.js` | Everything the page says or plays |
| `static/voice/` | Ready-made clips, made by `scripts/make_clips.py` |
| `scripts/bench.py` | Quality, latency and cost on fixed calls |
| `data/playbooks.json` | Scams, genuine calls and three legal facts, with sources |
| `data/eval.json`, `holdout.json`, `unseen.json` | Benchmark calls that we made up |
| `data/reported.json` | Benchmark calls based on published cases, each with its source |
