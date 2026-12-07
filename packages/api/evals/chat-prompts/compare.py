import argparse
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from run import CASES, JOBS, MODEL, run

MODELS = [MODEL, "gpt-6.1-terra", "gpt-6-luna"]


def main():
    parser = argparse.ArgumentParser(description="Compare Codex models on matched ORC Harbor cases")
    parser.add_argument("--label", required=True)
    parser.add_argument("--model", action="append", dest="models")
    parser.add_argument("--suite", choices=["challenge", "smoke", "stress", "all"], default="challenge")
    parser.add_argument("--attempts", type=int, default=1)
    parser.add_argument("--concurrency", type=int, default=2, help="simultaneous trials per model")
    parser.add_argument("--parallel-models", type=int, default=2, help="simultaneous model jobs")
    parser.add_argument("--jobs", type=Path, default=JOBS)
    parser.add_argument("--candidate", type=Path)
    args = parser.parse_args()
    models = args.models or MODELS
    if any(Path(name).name != name or name in {"", ".", ".."} for name in [args.label, *models]):
        parser.error("Labels and models must be single path components")
    if min(args.attempts, args.concurrency, args.parallel_models) < 1 or len(set(models)) != len(models):
        parser.error("Use positive attempt/concurrency counts and unique models")

    cases = [name for name, case in CASES.items() if args.suite in {"all", case.get("suite", "smoke")}]
    candidate = json.loads(args.candidate.read_text()) if args.candidate else None

    def benchmark(model):
        trials = run(cases, args.jobs, f"{args.label}-{model}", model, args.attempts, args.concurrency, candidate)
        scores = {}
        for trial, result in trials.items():
            family = CASES[result["case_name"]].get("family", "smoke")
            score = scores.setdefault(family, {"passed": 0, "total": 0})
            score["passed"] += result["passed"]
            score["total"] += 1
        return model, {
            "passed": sum(trial["passed"] for trial in trials.values()),
            "total": len(trials),
            "calls": sum(trial["calls"] for trial in trials.values()),
            "input_tokens": sum(trial["n_input_tokens"] for trial in trials.values()),
            "output_tokens": sum(trial["n_output_tokens"] for trial in trials.values()),
            "families": scores,
            "cases": {trial: result["passed"] for trial, result in trials.items()},
        }

    with ThreadPoolExecutor(max_workers=min(len(models), args.parallel_models)) as workers:
        comparison = dict(workers.map(benchmark, models))
    report = args.jobs / f"{args.label}-matrix.json"
    report.write_text(json.dumps(comparison, indent=2) + "\n")
    for model, score in comparison.items():
        print(f"{model}: {score['passed']}/{score['total']} passed, {score['calls']} calls, "
              f"{score['input_tokens']} input tokens, {score['output_tokens']} output tokens")


if __name__ == "__main__":
    main()
