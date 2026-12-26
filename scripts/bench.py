"""Run the fixed evaluation calls through the real agent and report quality, latency and cost.

    python scripts/bench.py                      playbooks in the prompt, held by Moss's prefix cache
    python scripts/bench.py --knowledge search   Moss searches the index inside each request instead
    python scripts/bench.py --knowledge none     no playbooks at all
    python scripts/bench.py --set unseen --parallel 4   56 calls that had not been used for tuning before their first run
    python scripts/bench.py --set reported  15 calls based on published cases and official pages
    python scripts/bench.py --unlabelled    hide who is speaking, as with a phone on speaker
    python scripts/bench.py --parallel 4    several calls at once

Timings are taken in this process, network included. The default is one call at a time,
which is what one person on one phone gets."""

import argparse
import asyncio
import json
import sys
from pathlib import Path

ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT))

from app.agent import MODEL, Agent  # noqa: E402
from app.calls import Call  # noqa: E402
from app.knowledge import Playbooks  # noqa: E402

# moss/fastlane-1, https://docs.moss.dev/docs/inference/pricing, read 25 Dec 2026
INPUT, CACHED, OUTPUT, RETRIEVAL = 0.25e-6, 0.03e-6, 1.75e-6, 0.50e-3


def percentile(values, p):
    ordered = sorted(values)
    return ordered[max(0, -(-len(ordered) * p // 100) - 1)] if ordered else None


async def play(agent, case, gate, unlabelled, pause):
    async with gate:
        call, stop_at = Call(), None
        for n, (speaker, text) in enumerate(case["lines"], 1):
            await asyncio.sleep(pause)  # nobody answers at once, and Kavach uses the time to read ahead
            verdict = await agent.hear(call, "unknown" if unlabelled else speaker, text)
            if verdict.get("offline"):
                raise RuntimeError("Moss request failed; see the log above")
            if stop_at is None and call.level == "STOP":
                stop_at = n
        if case["scam"]:
            ok = stop_at is not None and stop_at <= case["stop_by"]
            acted = bool(call.alerts) and call.paused
        else:
            ok = call.level != "STOP"
            acted = not (call.alerts or call.paused or call.evidence or call.questions)
        return {"id": case["id"], "scam": case["scam"], "ok": ok, "acted": acted, "level": call.level, "stop_at": stop_at,
                "named": (call.scam or {}).get("id"), "named_right": (call.scam or {}).get("id") in case.get("kind", [None]), "evidence": [e["value"] for e in call.evidence], "questions": call.questions,
                "advice": call.advice}


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--knowledge", default="prompt", choices=["prompt", "search", "none"])
    parser.add_argument("--trials", type=int, default=1)
    parser.add_argument("--parallel", type=int, default=1)
    parser.add_argument("--set", default="eval", choices=["eval", "holdout", "unseen", "reported"])
    parser.add_argument("--unlabelled", action="store_true")
    parser.add_argument("--pause", type=float, default=0.4, help="seconds between two lines")
    parser.add_argument("--only", help="comma-separated call ids")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()

    playbooks = {"prompt": lambda: Playbooks(), "search": lambda: Playbooks(limit=0), "none": lambda: Playbooks(docs=[])}
    agent = Agent(playbooks=playbooks[args.knowledge]())
    await agent.warm_up()
    cases = json.loads((ROOT / "data" / f"{args.set}.json").read_text(encoding="utf-8"))
    if args.only:
        cases = [c for c in cases if c["id"] in args.only.split(",")]
    cases *= args.trials
    gate = asyncio.Semaphore(args.parallel)
    rows = await asyncio.gather(*(play(agent, c, gate, args.unlabelled, args.pause) for c in cases))

    for r in rows:
        if args.verbose or not (r["ok"] and r["acted"] and r["named_right"]):
            print(json.dumps(r, ensure_ascii=False))
    scam, fine = [r for r in rows if r["scam"]], [r for r in rows if not r["scam"]]
    spent = agent.spent
    cost = (spent["input"] - spent["cached"]) * INPUT + spent["cached"] * CACHED + spent["output"] * OUTPUT
    cost += (len(agent.timings) + 1) * RETRIEVAL if args.knowledge == "search" else 0
    column = lambda key: [t[key] for t in agent.timings if t[key] is not None]
    summary = {
        "model": MODEL,
        "knowledge": args.knowledge,
        "set": args.set,
        "speaker_labels": not args.unlabelled,
        "parallel_calls": args.parallel,
        "calls": len(rows),
        "lines": len(agent.timings),
        "scams_stopped_in_time": f"{sum(r['ok'] for r in scam)}/{len(scam)}",
        "scams_guardian_and_hold": f"{sum(r['acted'] for r in scam)}/{len(scam)}",
        "scams_named_right": f"{sum(r['named_right'] for r in scam)}/{len(scam)}",
        "genuine_calls_not_stopped": f"{sum(r['ok'] for r in fine)}/{len(fine)}",
        "genuine_calls_no_action": f"{sum(r['acted'] for r in fine)}/{len(fine)}",
        **{f"{k}_p50_p95": [percentile(column(k), 50), percentile(column(k), 95)] for k in ("ttft_ms", "useful_ms", "total_ms")},
        **{f"ttft_under_{limit}ms": f"{sum(t < limit for t in column('ttft_ms'))}/{len(column('ttft_ms'))}" for limit in (100, 200)},
        # Moss caches in blocks of 64 tokens. Lines with more than one block to read take about 25 ms longer.
        "lines_over_one_block": f"{sum(t.get('input_tokens', 0) - t.get('cached_tokens', 0) > 64 for t in agent.timings)}/{len(agent.timings)}",
        "cost_usd": round(cost, 4),
        "cost_per_call_usd": round(cost / len(rows), 5),
    }
    print(json.dumps(summary, indent=2))
    out = ROOT / "results"
    out.mkdir(exist_ok=True)
    (out / f"{args.set}-{args.knowledge}{'-unlabelled' if args.unlabelled else ''}-x{args.parallel}.json").write_text(json.dumps({"summary": summary, "calls": rows}, indent=1, ensure_ascii=False))


asyncio.run(main())
