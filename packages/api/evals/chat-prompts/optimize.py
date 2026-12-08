import argparse
import json
import subprocess
import tempfile
import uuid
from pathlib import Path

from gepa.optimize_anything import EngineConfig, GEPAConfig, ReflectionConfig, optimize_anything

from codex_cli import codex_args
from run import CASES, JOBS, MODEL, run


def reflect(prompt, model):
    with tempfile.TemporaryDirectory(prefix="orc-harbor-reflection-") as directory:
        result = subprocess.run(
            [*codex_args(model), "-"], input=prompt, cwd=directory, text=True,
            capture_output=True, check=True, timeout=150,
        )
    answers = [
        event["item"]["text"]
        for event in map(json.loads, result.stdout.splitlines())
        if event["type"] == "item.completed" and event["item"]["type"] == "agent_message"
    ]
    if not answers:
        raise RuntimeError("Codex did not return a reflection")
    return answers[-1]


def main():
    parser = argparse.ArgumentParser(description="Tune ORC chat prompts using GEPA and Harbor")
    parser.add_argument("seed", type=Path, help="JSON seed with prompt and descriptions")
    parser.add_argument("output", type=Path)
    parser.add_argument("--jobs", type=Path, default=JOBS)
    parser.add_argument("--eval-model", default=MODEL)
    parser.add_argument("--reflection-model", default=MODEL)
    parser.add_argument("--suite", choices=["all", "smoke", "challenge"], default="all")
    parser.add_argument("--metric-calls", type=int, default=12)
    parser.add_argument("--proposals", type=int, default=2)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Choose a new output file")
    seed = json.loads(args.seed.read_text())
    keys = set(seed["descriptions"])
    cases = {
        name: case for name, case in CASES.items()
        if args.suite in {"all", case.get("suite", "smoke")}
    }

    def evaluate(candidate, example):
        try:
            variant = json.loads(candidate)
            descriptions = variant["descriptions"]
            prompt = variant["prompt"]
            if set(descriptions) != keys or not 0 < len(prompt) <= 1050:
                raise ValueError("Use the seed tool names and a prompt of at most 1050 characters")
            if not all(isinstance(text, str) and 0 < len(text) <= 1600 for text in descriptions.values()):
                raise ValueError("Each description must be a nonempty string of at most 1600 characters")
        except (ValueError, KeyError, TypeError) as error:
            return 0.0, {"error": str(error)}

        label = f"gepa-{example}-{uuid.uuid4().hex[:8]}"
        results = run([example], args.jobs, label, model=args.eval_model, concurrency=1, candidate=variant)
        name, grade = next(iter(results.items()))
        submission = json.loads((args.jobs / label / name / "agent" / "submission.json").read_text())
        correctness = 0.9 if grade["passed"] else 0.0
        efficiency = 0.06 if grade["call_budget"] and correctness else 0.0
        compactness = 0.04 * max(0, 1 - len(prompt) / 1050) if correctness else 0.0
        return correctness + efficiency + compactness, {
            "request": CASES[example]["prompt"],
            "checks": {key: grade[key] for key in ("passed", "answer", "required_tools", "calls", "invoked")},
            "response": submission["answer"],
        }

    result = optimize_anything(
        seed_candidate=json.dumps(seed),
        evaluator=evaluate,
        dataset=[name for name, case in cases.items() if case["split"] == "train"],
        valset=[name for name, case in cases.items() if case["split"] == "validate"],
        config=GEPAConfig(
            engine=EngineConfig(
                max_metric_calls=args.metric_calls, max_candidate_proposals=args.proposals,
                max_workers=3, cache_evaluation=True,
            ),
            reflection=ReflectionConfig(
                reflection_lm=lambda prompt: reflect(prompt, args.reflection_model),
                reflection_minibatch_size=2,
                reflection_prompt_template=(
                    "Current candidate:\n<curr_param>\n\nHarbor feedback:\n<side_info>\n\n"
                    "Improve tool selection and task success while keeping chat instructions compact. "
                    "Revise the JSON only where the feedback supports a change. Preserve simple replies, "
                    "scoped evidence, credential privacy, human edits, real links and the Markdown default. "
                    "Keep interactive components limited to webchat. Never add fixture facts. Keep the same "
                    "prompt and descriptions keys, tool names and capabilities. The decoded prompt "
                    "string must be at most 1050 characters. Wrap valid JSON in one fenced block."
                ),
            ),
        ),
    )
    best = result.best_candidate
    if isinstance(best, dict):
        best = next(iter(best.values()))
    args.output.write_text(json.dumps(json.loads(best), indent=2) + "\n")


if __name__ == "__main__":
    main()
