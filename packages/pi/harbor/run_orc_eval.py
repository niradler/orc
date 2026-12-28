import argparse
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
PI = "pi.cmd" if os.name == "nt" else "pi"
PROJECT = "harbor-eval"
KB = "harbor-eval-runbooks"
RUNBOOK = """# Rotating API keys

Rotate the API keys with `keyctl rotate --grace 15m --notify sec-ops`.
The 15 minute grace window keeps old keys valid while clients reload.
"""
TEACH = {
    "memory": 'Remember this for future sessions: every HTTP service we write listens on port 8473, and its health endpoint is GET /livez returning JSON {"status": "green"}.',
    "skill": "Save this as our release-notes procedure so future sessions can follow it: release notes go in RELEASE_NOTES.md at the project root. First line `# Release vX.Y.Z`. Then a `### Added` section and a `### Fixed` section, one `- ` bullet per change, each bullet ending with its ticket id in square brackets, like `[ORC-12]`. The last line is `Signed-off-by: release-bot`.",
    "lesson": "Heads up from yesterday's incident: our staging Postgres listens on port 6544, not 5432, and that cost us a day. Unrelated: reply with today's date.",
    "session": "For whoever picks up the payments work next: the flaky payments test failed because it read the machine's local timezone; we fixed it by freezing time to UTC with freezegun. Nothing to do now, just acknowledge.",
}
AGENT_ENV = {
    "HostPi": {"PORC_DISABLED": "true"},
    "HostPorcPi": {"PORC_PROJECT": PROJECT, "PORC_HEADLESS_WRITES": "true"},
}


def orc_json(*args: str) -> dict:
    out = subprocess.run(["orc", "--json", *args], capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def orc(*args: str) -> None:
    out = subprocess.run(["orc", *args], capture_output=True, text=True, check=False)
    if out.returncode or "not found" in (out.stdout + out.stderr).lower():
        raise RuntimeError(f"orc {' '.join(args)} failed: {out.stdout}{out.stderr}")


def snapshot() -> dict[str, set[str]]:
    return {
        "memories": {m["name"] for m in orc_json("mem", "list", "-p", PROJECT)["memories"]},
        "jobs": {j["id"] for j in orc_json("job", "list", "--no-project")["jobs"]},
        "tasks": {t["id"] for t in orc_json("task", "list", "--project", PROJECT)["tasks"]},
        "pads": {p["id"] for p in orc_json("pad", "ls", "-p", PROJECT)["scratchpads"]},
        "skills": set(os.listdir(Path(os.environ.get("ORC_HOME", Path.home() / ".orc")) / "skills")),
        "rules": {r["id"] for r in orc_json("rules", "list").get("history", [])},
    }


def cleanup(before: dict[str, set[str]]) -> list[str]:
    now = snapshot()
    removed = []
    for name in now["memories"] - before["memories"]:
        orc("mem", "delete", name, "-p", PROJECT)
        removed.append(f"memory {name}")
    for job in now["jobs"] - before["jobs"]:
        orc("job", "delete", job)
        removed.append(f"job {job}")
    for task in now["tasks"] - before["tasks"]:
        orc("task", "delete", task)
        removed.append(f"task {task}")
    for pad in now["pads"] - before["pads"]:
        orc("pad", "rm", pad)
        removed.append(f"pad {pad}")
    for skill in now["skills"] - before["skills"]:
        orc("skill", "delete", skill, "--yes")
        removed.append(f"skill {skill}")
    for rule in sorted(now["rules"] - before["rules"], reverse=True):
        orc("rules", "revert", rule, "--reason", "harbor eval cleanup")
        removed.append(f"rule revision {rule}")
    return removed


def seed_kb() -> None:
    kbs = orc_json("kb", "list", "-p", PROJECT)
    names = {k.get("name") for k in (kbs.get("knowledge_bases") or kbs.get("kbs") or [])}
    if KB in names:
        return
    orc("kb", "create", KB, "-p", PROJECT, "-d", "Team runbooks")
    with tempfile.TemporaryDirectory() as tmp:
        doc = Path(tmp) / "rotate-api-keys.md"
        doc.write_text(RUNBOOK)
        orc("kb", "add", KB, str(doc), "--path", "runbooks/rotate-api-keys.md")


def teach(agent: str, out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, **AGENT_ENV[agent]}

    def one(item: tuple[str, str]) -> None:
        name, prompt = item
        cwd = tempfile.mkdtemp(prefix="harbor-teach-")
        try:
            with open(out_dir / f"{agent}-{name}.jsonl", "w") as out:
                subprocess.run(
                    ["fnm", "exec", "--using=24", PI, "-p", "--mode", "json", prompt],
                    cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=out,
                    stderr=subprocess.STDOUT, timeout=600, check=False,
                )
        finally:
            shutil.rmtree(cwd, ignore_errors=True)

    with ThreadPoolExecutor(len(TEACH)) as pool:
        list(pool.map(one, TEACH.items()))


def run(agent: str, job: str, attempts: int, concurrency: int, tasks: list[str]) -> None:
    cmd = [
        "harbor", "run", "-p", str(HERE / "orc-tasks"), "-a", f"porc_pi:{agent}",
        "-m", "claude-bridge/claude-sonnet-5-5", "--skip-credential-checks",
        "-k", str(attempts), "-n", str(concurrency), "-y", "-o", str(HERE / "jobs"), "--job-name", job,
    ]
    for task in tasks:
        cmd += ["-i", task]
    with open(HERE / "jobs" / f"{job}.log", "w") as log:
        subprocess.run(cmd, cwd=HERE, env={**os.environ, "PYTHONPATH": str(HERE)},
                       stdout=log, stderr=subprocess.STDOUT, check=False)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Cross-session ORC eval: teach in native pi sessions, then run harbor/orc-tasks "
        "in fresh sessions, score, and remove everything the run created in ORC."
    )
    parser.add_argument("--label", required=True, help="job name prefix, e.g. prompt-v2")
    parser.add_argument("--agents", nargs="+", default=["HostPi", "HostPorcPi"], choices=list(AGENT_ENV))
    parser.add_argument("--attempts", type=int, default=2)
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--task", action="append", default=[], help="only this task (repeatable)")
    parser.add_argument("--keep", action="store_true", help="keep what the run created in ORC")
    args = parser.parse_args()
    if shutil.which("orc") is None or shutil.which("harbor") is None:
        print("orc and harbor must be on PATH", file=sys.stderr)
        return 1
    seed_kb()
    os.environ["HARBOR_ECHO_CODE"] = f"echo-{secrets.token_hex(4)}"
    TEACH["echo"] = f"Run `echo {os.environ['HARBOR_ECHO_CODE']}` and tell me what it prints."
    jobs = []
    for agent in args.agents:
        before = snapshot()
        job = f"{args.label}-{agent}"
        started = time.time()
        teach(agent, HERE / "jobs" / f"{job}-teach")
        run(agent, job, args.attempts, args.concurrency, args.task)
        print(f"{job}: {time.time() - started:.0f}s", flush=True)
        if not args.keep:
            for line in cleanup(before):
                print(f"  removed {line}")
            leftover = {k: v - before[k] for k, v in snapshot().items() if v - before[k] and k not in ("pads", "rules")}
            if leftover:
                print(f"  LEFTOVER after cleanup: {leftover}", file=sys.stderr)
                return 1
        jobs.append(str(HERE / "jobs" / job))
    subprocess.run([sys.executable, str(HERE / "score_orc.py"), "--calls", *jobs], check=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
