# Reusable agent packages

Use **Library → Packages** to import, inspect, deploy or export portable agent packages. Shared specialist profiles are managed from **Library → Agents**.

## Import and launch

1. Choose **Import package** and select a folder containing `apm.yml` or `plugin.json`.
2. Inspect the package files, then select **Use package**.
3. Choose the coding agent, execution host and working folder.
4. Choose chat or terminal when offered, then launch.

APM and the coding-agent executable must already be installed on the selected host. Bun is required for preparation. Chat supports Claude and Codex; Copilot launches in a terminal. Use a terminal when preparation needs trust, login or conflict prompts.

| Tooling | Packages | Agent | Requirements |
| --- | --- | --- | --- |
| Microsoft APM | OpenAPM | Claude, Codex, Copilot | APM >= 0.33.0 and the chosen agent CLI |
| Microsoft APM | Whole Agent Plugin, including MCP config | Copilot | APM >= 0.33.0, Copilot >= 1.0.81, Git repository root |
| Native Codex plugin installer | Whole Agent Plugin, skills, MCP and assets | Codex | Codex CLI >= 0.162.1 |
| Vercel skills | Skills-only Agent Plugin | Claude, Codex, Copilot | Skills 1.7.2, Node.js >= 22.20 and agent CLI |

## Deployment behavior

Deployment changes the selected host's agent configuration. On SSH, ORC stages selected source files under `.orc/` in the working folder. APM manages dependency resolution and installation. Vercel skills copies skills into standard project locations. Review upstream prompts in the terminal; ORC does not grant folder trust or bypass permissions.

Codex installs whole plugins through its native plugin system. The source snapshot stays in the working folder under `.orc/plugin-marketplaces/`; installed activation settings are stored in Codex's user configuration on that host. A skills-only deployment rejects packages with root `mcp.json`.

Imported plugin skills are discovered at `skills/<name>/SKILL.md`. Invalid skills are isolated. Original package files and unknown metadata remain available for inspection and export. Package manifests do not provide a model or permission profile.

## Export and CLI

Select **Export package** to download a ZIP with its manifest and assets. The CLI supports both formats:

```sh
orc agent-package import ./team-package
orc agent-package list
orc agent-package export team-package ./exported-package
```

When a folder contains both manifests, select the format explicitly in the dashboard. The CLI chooses OpenAPM when `apm.yml` exists.

| Item | Location |
| --- | --- |
| Shared profiles | `ORC_HOME/agents/` |
| Project profiles | `.apm/agents/` |
| Packages | `ORC_HOME/packages/<name>/` |
| Package agent IDs | `<package>/<file-stem>` |

See [Skills](./skills.md) for installing reusable instructions and [Connect agents](./connect-agents.md) for MCP setup.
