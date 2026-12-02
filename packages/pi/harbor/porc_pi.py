from pathlib import Path

from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment

BUNDLE = Path(__file__).resolve().parent.parent / "dist" / "porc.js"
REMOTE_BUNDLE = "/tmp/porc/porc.js"

CONTAINER_DEFAULTS = {
    "PORC_API_BASE": "http://host.docker.internal:7700",
    "PORC_MCP_TRANSPORT": "http",
    "PORC_RULES": "false",
    "PORC_ASK_PROJECT": "false",
}


class PorcPi(Pi):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        for key, value in CONTAINER_DEFAULTS.items():
            self._extra_env.setdefault(key, value)

    async def install(self, environment: BaseEnvironment) -> None:
        if not BUNDLE.exists():
            raise FileNotFoundError(f"{BUNDLE} missing: run `bun run bundle` in packages/pi")
        await super().install(environment)
        await environment.upload_file(BUNDLE, REMOTE_BUNDLE)
        await self.exec_as_root(environment, command=f"chmod -R a+rX {Path(REMOTE_BUNDLE).parent}")

    def build_cli_flags(self) -> str:
        return f"{super().build_cli_flags()} --extension {REMOTE_BUNDLE}".strip()
