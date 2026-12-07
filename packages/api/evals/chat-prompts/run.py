import argparse
import json
import math
import os
import shutil
import subprocess
import tempfile
from collections import Counter
from pathlib import Path

from verify import grade

HERE = Path(__file__).resolve().parent
CASES = json.loads((HERE / "cases.json").read_text())
MODEL = "gpt-6.1-sol"
JOBS = HERE.parents[3] / ".orc" / "evals" / "chat-prompt-jobs"
TUNABLE_TOOLS = (
    "tool_search", "tool_describe", "tool_invoke", "tool_execute", "context",
    "task_list", "task_get", "session_list", "session_search", "session_read", "pad_update",
)


def snapshot():
    fixture = HERE / "fixture.ts"

    def read(*args):
        env = os.environ.copy()
        env.pop("ORC_EVAL_CANDIDATE", None)
        return subprocess.check_output(["bun", str(fixture), *args], env=env, text=True, timeout=20)

    descriptions = json.loads(read("descriptions"))
    return {
        "prompt": read("prompt", "channel"),
        "descriptions": {name: descriptions[name] for name in TUNABLE_TOOLS},
    }


def run(cases, jobs, label, model=MODEL, attempts=1, concurrency=3, candidate=None):
    harbor = os.environ.get("ORC_EVAL_HARBOR") or shutil.which("harbor")
    if not harbor:
        installed = Path.home() / ".local" / "bin" / "harbor"
        harbor = str(installed) if os.access(installed, os.X_OK) else None
    if not harbor:
        raise RuntimeError("Install Harbor 0.27.0 or set ORC_EVAL_HARBOR to its executable")
    jobs = jobs.resolve()
    if (jobs / label).exists():
        raise ValueError(f"Harbor job already exists: {jobs / label}")
    with tempfile.TemporaryDirectory(prefix="orc-chat-cases-") as directory:
        root = Path(directory)
        for name in cases:
            case = CASES[name]
            task = root / name
            (task / "environment").mkdir(parents=True)
            (task / "tests").mkdir()
            (task / "instruction.md").write_text(case["prompt"] + "\n")
            (task / "task.toml").write_text(
                'schema_version = "1.1"\n[agent]\ntimeout_sec = 150\n'
                '[verifier]\ntimeout_sec = 20\n[environment]\nallow_internet = false\n'
            )
            (task / "environment" / "Dockerfile").write_text(
                "FROM python:3.13-slim\n" + f"RUN echo {case['surface']} > /surface && echo {case.get('profile', 'smoke')} > /profile\n"
            )
            (task / "tests" / "case.json").write_text(json.dumps(case))
            (task / "tests" / "test.sh").write_text("#!/bin/sh\nset -eu\npython /tests/verify.py\n")
            shutil.copyfile(HERE / "verify.py", task / "tests" / "verify.py")
        opts = dict(os.environ, PYTHONPATH=str(HERE), ORC_EVAL_CANDIDATE=json.dumps(candidate or {}))
        subprocess.run(
            [harbor, "run", "-p", str(root), "-a", "host_codex:HostCodex", "-m", model,
             "--skip-credential-checks", "-n", str(concurrency), "-k", str(attempts), "-y",
             "-o", str(jobs), "--job-name", label],
            check=True, env=opts, timeout=max(900, 210 * math.ceil(len(cases) * attempts / concurrency)),
        )
    summaries = {}
    for trial in sorted((jobs / label).iterdir()):
        checks = trial / "verifier" / "checks.json"
        result = trial / "result.json"
        if not trial.is_dir() or not result.is_file():
            continue
        outcome = json.loads(result.read_text())
        if outcome.get("exception_info") or not checks.is_file():
            raise RuntimeError(f"Harbor infrastructure error in {result}")
        grades = json.loads(checks.read_text())
        if "error" in grades:
            raise RuntimeError(f"Missing trial evidence in {checks}")
        summaries[trial.name] = {
            **grades,
            **(outcome.get("agent_result") or {}),
            "case_name": outcome["task_name"],
        }
    observed = Counter(trial["case_name"] for trial in summaries.values())
    expected = {case: attempts for case in cases}
    if observed != expected:
        raise RuntimeError(f"Expected Harbor trials {expected}, got {dict(observed)}")
    (jobs / label / "summary.json").write_text(json.dumps(summaries, indent=2) + "\n")
    return summaries


def regrade(job: Path):
    summary = json.loads((job / "summary.json").read_text())
    result = {}
    for trial, score in summary.items():
        trial_dir = job / trial
        name = score.get("case_name") or json.loads((trial_dir / "result.json").read_text())["task_name"]
        submission = json.loads((trial_dir / "agent" / "submission.json").read_text())
        result[trial] = {**score, **grade(CASES[name], submission), "case_name": name}
    return result


def main():
    parser = argparse.ArgumentParser(description="Run the ORC chat prompt suite in Harbor")
    parser.add_argument("--label")
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--snapshot", action="store_true", help="print current prompt and descriptions as JSON")
    actions.add_argument("--regrade", type=Path, metavar="JOB_DIR", help="apply current checks to a captured job as JSON")
    parser.add_argument("--jobs", type=Path, default=JOBS)
    parser.add_argument("--model", default=MODEL)
    parser.add_argument("--attempts", type=int, default=1)
    parser.add_argument("--concurrency", type=int, default=3)
    parser.add_argument("--split", choices=["all", "train", "validate", "holdout"], default="all")
    parser.add_argument("--suite", choices=["all", "smoke", "challenge", "stress"], default="all")
    parser.add_argument("--case", action="append", choices=CASES)
    parser.add_argument("--candidate", type=Path)
    args = parser.parse_args()
    if args.snapshot:
        print(json.dumps(snapshot(), indent=2))
        return
    if args.regrade:
        print(json.dumps(regrade(args.regrade), indent=2))
        return
    if not args.label:
        parser.error("--label is required when running trials")
    if args.attempts < 1 or args.concurrency < 1 or Path(args.label).name != args.label or args.label in {".", ".."}:
        parser.error("Use positive attempt/concurrency counts and a single-directory label")
    cases = args.case or [
        name for name, case in CASES.items()
        if args.split in {"all", case["split"]} and args.suite in {"all", case.get("suite", "smoke")}
    ]
    if not cases:
        parser.error("No cases match the selected suite and split")
    results = run(cases, args.jobs, args.label, args.model, args.attempts, args.concurrency,
                  json.loads(args.candidate.read_text()) if args.candidate else None)
    for trial, result in results.items():
        print(f"{trial}: {'PASS' if result['passed'] else 'FAIL'}, {result['calls']} calls")
    print(f"{sum(result['passed'] for result in results.values())}/{len(results)} passed")


if __name__ == "__main__":
    main()
