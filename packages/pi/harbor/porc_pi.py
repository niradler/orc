import asyncio
import os
import shutil
import tempfile
from pathlib import Path
from typing import ClassVar

from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

DOCKER_TOOLS = Path(__file__).resolve().parent / "docker-tools.ts"
USAGE_GUARD = Path(__file__).resolve().parents[1] / "dev" / "extra-usage-guard.ts"
CHECKPOINT = Path(__file__).resolve().parents[1] / "extensions" / "context-checkpoint.ts"
PI = "pi.cmd" if os.name == "nt" else "pi"


class HostPi(Pi):
    PORC_ENV: ClassVar[dict[str, str]] = {"PORC_DISABLED": "true"}
    EXTENSIONS: ClassVar[tuple[Path, ...]] = (DOCKER_TOOLS, USAGE_GUARD)

    async def setup(self, environment: BaseEnvironment) -> None:
        return None

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        container = await self._container(environment)
        workdir = (await environment.exec("pwd")).stdout.strip()
        env = {
            k: v for k, v in os.environ.items() if not k.startswith(("ANTHROPIC_", "CLAUDE_CODE_"))
        }
        env |= {
            "PI_DOCKER_CONTAINER": container,
            "PI_DOCKER_WORKDIR": workdir,
            "CLAUDE_BRIDGE_DEBUG": "1",
            **self.PORC_ENV,
        }
        session_dir = self.logs_dir.resolve() / self._SESSIONS_DIRECTORY
        session_dir.mkdir(parents=True, exist_ok=True)
        cwd = os.path.realpath(tempfile.mkdtemp(prefix="harbor-pi-"))
        try:
            with open(self.logs_dir / self._OUTPUT_FILENAME, "wb") as out:
                for turn, text in enumerate(instruction.split("\n<<<TURN>>>\n")):
                    await self._turn(text, turn > 0, session_dir, cwd, env, out)
        finally:
            shutil.rmtree(cwd, ignore_errors=True)

    async def _turn(self, text: str, resume: bool, session_dir: Path, cwd: str, env: dict, out) -> None:
        proc = await asyncio.create_subprocess_exec(
            "fnm", "exec", "--using=24", PI, "--print", "--mode", "json",
            "--session-dir", str(session_dir), *(["--continue"] if resume else []),
            *(arg for ext in self.EXTENSIONS for arg in ("-e", str(ext))),
            cwd=cwd, env=env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT, limit=1 << 26,
        )
        try:
            proc.stdin.write(text.encode())
            proc.stdin.close()
            async for line in proc.stdout:
                if b'"type":"message_update"' not in line:
                    out.write(line)
                    out.flush()
            await proc.wait()
        finally:
            if proc.returncode is None:
                proc.kill()

    async def _container(self, environment: BaseEnvironment) -> str:
        from harbor.environments.docker.docker import (
            _sanitize_docker_compose_project_name,
        )

        project = _sanitize_docker_compose_project_name(environment.session_id)
        proc = await asyncio.create_subprocess_exec(
            "docker", "ps", "-q",
            "--filter", f"label=com.docker.compose.project={project}",
            "--filter", "label=com.docker.compose.service=main",
            stdout=asyncio.subprocess.PIPE,
        )
        out, _ = await proc.communicate()
        ids = out.decode().split()
        if len(ids) != 1:
            raise RuntimeError(f"expected one main container for {project}, found {ids}")
        return ids[0]


class HostPorcPi(HostPi):
    PORC_ENV: ClassVar[dict[str, str]] = {"PORC_PROJECT": "harbor-eval", "PORC_HEADLESS_WRITES": "true"}


class HostPorcPiCheckpoint(HostPorcPi):
    PORC_ENV: ClassVar[dict[str, str]] = {**HostPorcPi.PORC_ENV, "PORC_CONTEXT_MODE": "managed"}
    EXTENSIONS: ClassVar[tuple[Path, ...]] = (DOCKER_TOOLS, USAGE_GUARD, CHECKPOINT)
