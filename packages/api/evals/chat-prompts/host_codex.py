import asyncio
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

from codex_cli import codex_args, codex_binary

HERE = Path(__file__).resolve().parent
FIXTURE = HERE / "fixture.ts"


class HostCodex(BaseAgent):
    @staticmethod
    def name():
        return "orc-host-codex"

    def version(self):
        return subprocess.check_output([codex_binary(), "--version"], text=True, timeout=10).strip()

    async def setup(self, environment: BaseEnvironment):
        if not codex_binary() or not shutil.which("bun"):
            raise RuntimeError("Codex and Bun must be available on the host")

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext):
        surface = (await environment.exec("cat /surface")).stdout.strip()
        if surface not in {"web", "channel"}:
            raise ValueError(f"Unexpected chat surface: {surface}")
        profile = (await environment.exec("cat /profile")).stdout.strip()
        candidate = os.environ.get("ORC_EVAL_CANDIDATE", "{}")
        logs = self.logs_dir.resolve()
        trace = logs / "mcp.jsonl"
        trace.touch()
        with tempfile.TemporaryDirectory(prefix="orc-harbor-chat-") as directory:
            fixture = subprocess.run(
                ["bun", str(FIXTURE), "prompt", surface],
                capture_output=True, text=True, check=True, timeout=20,
                env={**os.environ, "ORC_EVAL_CANDIDATE": candidate},
            )
            turn = subprocess.run(
                ["bun", str(FIXTURE), "turn", surface], input=instruction,
                capture_output=True, text=True, check=True, timeout=20,
            )
            fixture_home = Path(directory) / "fixture"
            fixture_home.mkdir()
            keys = {
                "HOME": str(fixture_home),
                "ORC_HOME": str(fixture_home),
                "ORC_DB_PATH": ":memory:",
                "ORC_ACTIVE_PROJECT": "Juniper",
                "ORC_API_SECRET": "harbor-fixture",
                "ORC_EVAL_CANDIDATE": candidate,
                "ORC_EVAL_PROFILE": profile,
            }
            config = [
                f"developer_instructions={json.dumps(fixture.stdout)}",
                f"mcp_servers.orc.command={json.dumps(shutil.which('bun'))}",
                f"mcp_servers.orc.args={json.dumps([str(FIXTURE), 'serve', str(trace)])}",
                "mcp_servers.orc.required=true",
                'mcp_servers.orc.default_tools_approval_mode="approve"',
                *(f"mcp_servers.orc.env.{name}={json.dumps(val)}" for name, val in keys.items()),
            ]
            model = self.model_name or "gpt-6.1-sol"
            args = codex_args(model)
            for entry in config:
                args += ["-c", entry]
            with (logs / "codex.jsonl").open("wb") as out, (logs / "codex.stderr").open("wb") as err:
                proc = await asyncio.create_subprocess_exec(
                    *args, "-", cwd=directory, stdin=asyncio.subprocess.PIPE, stdout=out, stderr=err,
                )
                try:
                    await proc.communicate(turn.stdout.encode())
                finally:
                    if proc.returncode is None:
                        proc.kill()
                        await proc.wait()

        final, usage = None, None
        for line in (logs / "codex.jsonl").read_text().splitlines():
            event = json.loads(line)
            if event["type"] == "item.completed":
                item = event["item"]
                if item["type"] == "mcp_tool_call" and item["server"] != "orc":
                    raise RuntimeError(f"Unexpected MCP server in fixture run: {item['server']}")
                if item["type"] == "agent_message":
                    final = item["text"]
            if event["type"] == "turn.completed":
                usage = event["usage"]
            if event["type"] == "turn.failed":
                raise RuntimeError(event["error"]["message"])
        if proc.returncode or usage is None or final is None:
            raise RuntimeError(f"Codex did not complete the turn. See {logs / 'codex.stderr'}")
        context.n_input_tokens = usage["input_tokens"]
        context.n_cache_tokens = usage["cached_input_tokens"]
        context.n_output_tokens = usage["output_tokens"]
        submission = logs / "submission.json"
        submission.write_text(json.dumps({
            "answer": final,
            "trace": [json.loads(line) for line in trace.read_text().splitlines()],
            "prompt_chars": len(fixture.stdout),
        }))
        await environment.upload_file(submission, "/tmp/submission.json")
