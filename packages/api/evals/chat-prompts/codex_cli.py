import os
import shutil
from pathlib import Path

DESKTOP_CODEX = Path(
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
)


def codex_binary():
    return os.getenv("ORC_EVAL_CODEX") or (
        str(DESKTOP_CODEX) if DESKTOP_CODEX.is_file() else shutil.which("codex")
    )


def codex_args(model):
    return [
        codex_binary(), "exec", "--ignore-user-config", "--skip-git-repo-check",
        "--ephemeral", "--sandbox", "read-only", "--disable", "shell_tool",
        "--disable", "plugins", "--disable", "apps", "--disable", "shell_snapshot",
        "-c", 'approval_policy="never"', "-c", 'web_search="disabled"',
        "-c", 'model_reasoning_effort="low"', "-m", model, "--json",
    ]
