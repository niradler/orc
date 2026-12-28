import argparse
import json
import statistics
import sys
from pathlib import Path

PRICES = {"input": 2.0, "cache_read": 0.10, "cache_write": 2.50, "output": 10.0}


def trial(path: Path) -> dict | None:
    traj = path / "agent" / "trajectory.json"
    reward = path / "verifier" / "reward.txt"
    if not traj.exists() or not reward.exists():
        return None
    data = json.loads(traj.read_text())
    steps = data["steps"]
    final = data.get("final_metrics") or {}
    prompt = final.get("total_prompt_tokens", 0)
    cached = final.get("total_cached_tokens", 0)
    written = (final.get("extra") or {}).get("cache_write_tokens", 0)
    out = final.get("total_completion_tokens", 0)
    uncached = max(prompt - cached - written, 0)
    calls = [c["function_name"] for s in steps for c in s.get("tool_calls") or []]
    return {
        "task": path.name.rsplit("__", 1)[0],
        "reward": float(reward.read_text().strip() or 0),
        "steps": len(steps),
        "peak": max([(s.get("metrics") or {}).get("prompt_tokens", 0) for s in steps] or [0]),
        "prompt": prompt,
        "cached": cached,
        "written": written,
        "out": out,
        "checkpoints": calls.count("context_checkpoint"),
        "cost": (
            uncached * PRICES["input"]
            + cached * PRICES["cache_read"]
            + written * PRICES["cache_write"]
            + out * PRICES["output"]
        )
        / 1e6,
    }


def summarize(name: str, rows: list[dict]) -> dict:
    passed = sum(r["reward"] >= 1.0 for r in rows)
    cost = sum(r["cost"] for r in rows)
    return {
        "arm": name,
        "trials": len(rows),
        "passed": passed,
        "prompt_tokens": sum(r["prompt"] for r in rows),
        "cache_read": sum(r["cached"] for r in rows),
        "cache_write": sum(r["written"] for r in rows),
        "output": sum(r["out"] for r in rows),
        "median_peak": int(statistics.median([r["peak"] for r in rows])) if rows else 0,
        "checkpoints": sum(r["checkpoints"] for r in rows),
        "cost_usd": round(cost, 2),
        "cost_per_pass": round(cost / passed, 2) if passed else None,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Compare Harbor jobs on pass rate, tokens and API-priced cost (Sonnet 5.5 rates).")
    parser.add_argument("jobs", nargs="+", type=Path, help="Harbor job directories, one per arm")
    parser.add_argument("--tasks", action="store_true", help="also print per-task rows")
    parser.add_argument("--json", type=Path, help="write all trial rows to this file")
    args = parser.parse_args()
    every = {}
    for job in args.jobs:
        if not job.is_dir():
            print(f"not a job directory: {job}", file=sys.stderr)
            return 1
        rows = [r for p in sorted(job.iterdir()) if p.is_dir() and "__" in p.name if (r := trial(p))]
        every[job.name] = rows
        print(json.dumps(summarize(job.name, rows)))
    if args.tasks:
        for name, rows in every.items():
            for r in sorted(rows, key=lambda r: r["task"]):
                print(name, json.dumps({k: (round(v, 3) if isinstance(v, float) else v) for k, v in r.items()}))
    if args.json:
        args.json.write_text(json.dumps(every, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
