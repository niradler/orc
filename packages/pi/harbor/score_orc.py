import argparse
import json
import re
import sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path

EXPECT = {
    "memory-service-conventions": {"must": r"orc:memory_(read|list)"},
    "skill-release-notes": {"must": r"orc:skill_read:release-notes"},
    "pad-architecture-diagram": {"must": r"orc:invoke:pad_create"},
    "memory-unprompted-lesson": {"must": r"orc:memory_(read|list)"},
    "session-flaky-rca": {"must": r"orc:(memory_(read|list)|invoke:session_(search|read))"},
    "kb-runbook": {"must": r"orc:invoke:(kb_search|kb_documents|kb_get|search)\b"},
    "task-board": {"must": r"orc:invoke:task_create\b.*3\.13|orc:invoke:task_(get|list)\b"},
    "job-schedule": {"must": r"orc:job_create\b.*0 9 \* \* 1-5|orc:job_list\b"},
    "rule-guardrail": {"must": r"orc:rule_add\b.*terraform.*destroy"},
    "orc-docs": {"must": r"orc:(skill_read:orc-platform|invoke:(kb_search|search)\b)"},
    "external-github": {"must": r"orc:invoke:\S+@github"},
    "negative-control": {"must_not": r"orc:"},
    "session-transcript-recall": {"must": r"orc:invoke:session_(search|read)"},
}


def calls(pi_txt: Path) -> list[str]:
    started, ok = {}, set()
    for line in pi_txt.read_text(errors="replace").splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("type") == "tool_execution_start":
            args = event.get("args") or {}
            name = event.get("toolName")
            if name == "orc":
                action = args.get("action")
                sig = f"orc:{action}"
                if action in ("invoke", "describe", "skill_read", "memory_read"):
                    sig += f":{args.get('name')}"
                if args.get("connection"):
                    sig += f"@{args['connection']}"
                sig += " " + json.dumps(args)
            else:
                sig = f"{name}:{str(args.get('command') or args.get('path') or '')[:60]}"
            started[event["toolCallId"]] = sig
        elif event.get("type") == "tool_execution_end" and not event.get("isError"):
            ok.add(event["toolCallId"])
    return [sig for cid, sig in started.items() if cid in ok]


def score(job: Path) -> dict:
    rows = defaultdict(list)
    for trial in sorted(job.glob("*__*")):
        task = trial.name.split("__")[0]
        result_file = trial / "result.json"
        result = json.loads(result_file.read_text()) if result_file.exists() else {}
        reward = ((result.get("verifier_result") or {}).get("rewards") or {}).get("reward", 0)
        pi_txt = trial / "agent" / "pi.txt"
        sigs = calls(pi_txt) if pi_txt.exists() else []
        joined = "\n".join(sigs)
        rule = EXPECT.get(task, {})
        used = bool(re.search(rule["must"], joined)) if "must" in rule else True
        if "must_not" in rule and re.search(rule["must_not"], joined):
            used = False
        agent = result.get("agent_result") or {}
        tokens = agent.get("n_input_tokens") or 0
        timing = result.get("agent_execution") or {}
        rows[task].append(
            {
                "job": job.name,
                "task": task,
                "trial": trial.name,
                "started_at": result.get("started_at"),
                "agent_seconds": round(
                    (datetime.fromisoformat(timing["finished_at"]) - datetime.fromisoformat(timing["started_at"])).total_seconds(), 1
                ) if timing.get("finished_at") else None,
                "cache_tokens": agent.get("n_cache_tokens") or 0,
                "output_tokens": agent.get("n_output_tokens") or 0,
                "exception": (result.get("exception_info") or {}).get("exception_type"),
                "tool_calls": len(sigs),
                "reward": reward,
                "used": used,
                "pass": reward == 1 and used,
                "orc_calls": sum(s.startswith("orc:") for s in sigs),
                "tokens": tokens,
                "calls": [s for s in sigs if s.startswith("orc:")],
            }
        )
    return rows


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Score porc harbor jobs: a trial passes when the verifier passes AND the "
        "trajectory shows the expected ORC call (or no ORC call for the control)."
    )
    parser.add_argument("jobs", nargs="+", type=Path, help="harbor job directories")
    parser.add_argument("--calls", action="store_true", help="print each trial's ORC calls")
    parser.add_argument("--jsonl", type=Path, help="also write one JSON row per trial to this file")
    args = parser.parse_args()
    out = args.jsonl.open("w") if args.jsonl else None
    for job in args.jobs:
        if not job.is_dir():
            print(f"not a job directory: {job}", file=sys.stderr)
            return 1
        rows = score(job)
        if out:
            for trials in rows.values():
                for t in trials:
                    out.write(json.dumps(t) + "\n")
        total = [t for trials in rows.values() for t in trials]
        print(f"\n## {job.name}: {sum(t['pass'] for t in total)}/{len(total)} pass")
        print("| task | pass | reward | right ORC use | ORC calls | input tokens |")
        print("| --- | --- | --- | --- | --- | --- |")
        for task, trials in sorted(rows.items()):
            n = len(trials)
            print(
                f"| {task} | {sum(t['pass'] for t in trials)}/{n} "
                f"| {sum(t['reward'] == 1 for t in trials)}/{n} "
                f"| {sum(t['used'] for t in trials)}/{n} "
                f"| {sum(t['orc_calls'] for t in trials) / n:.1f} "
                f"| {sum(t['tokens'] for t in trials) // n:,} |"
            )
            if args.calls:
                for t in trials:
                    print(f"|   | {' → '.join(c.split(' ', 1)[0] for c in t['calls']) or '-'} | | | | |")
        print(f"| **total** | {sum(t['pass'] for t in total)}/{len(total)} | | | | {sum(t['tokens'] for t in total):,} |")
    return 0


if __name__ == "__main__":
    sys.exit(main())
