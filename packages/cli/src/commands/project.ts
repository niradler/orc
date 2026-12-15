import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { globalConfigPath, loadConfig } from "@orcai/core/config";
import { DEFAULT_GITHUB_STATUS_LABELS, GithubSyncConfigSchema } from "@orcai/core/github-sync";
import { shortId } from "@orcai/core/ids";
import { TaskStatusSchema } from "@orcai/core/types";
import { createOrcClient } from "@orcai/sdk/client";
import { Command } from "commander";
import { commandError, isJson, jsonOut } from "../output.js";

export async function resolveProject(
  client: ReturnType<typeof createOrcClient>,
  opts: { project?: string | undefined; noProject?: boolean },
): Promise<{ id: string; name: string } | null> {
  if (opts.noProject) return null;

  const name = opts.project ?? loadConfig().activeProject;
  if (!name) {
    console.error("No project set. Use -p <name> or 'orc project use <name>'");
    process.exit(1);
  }

  const { data, error } = await client.projects.getByName(name);
  if (error || !data) {
    console.error(`Project not found: ${name}`);
    process.exit(1);
  }
  return { id: data.id, name: data.name };
}

function statusIcon(status: string): string {
  const icons: Record<string, string> = {
    active: "●",
    paused: "◐",
    archived: "○",
  };
  return icons[status] ?? "?";
}

function taskStatusIcon(status: string): string {
  const icons: Record<string, string> = {
    todo: "○",
    doing: "◐",
    review: "◉",
    changes_requested: "↩",
    blocked: "⊘",
    done: "●",
    cancelled: "✕",
  };
  return icons[status] ?? "?";
}

function priorityIcon(priority: string): string {
  const icons: Record<string, string> = {
    low: "↓",
    normal: "→",
    high: "↑",
    critical: "‼",
  };
  return icons[priority] ?? " ";
}

function configPath(): string {
  return globalConfigPath();
}

function readConfigFile(): Record<string, unknown> {
  const p = configPath();
  if (!existsSync(p)) return {};
  return JSON.parse(readFileSync(p, "utf-8"));
}

function writeConfigFile(cfg: Record<string, unknown>): void {
  writeFileSync(configPath(), `${JSON.stringify(cfg, null, 2)}\n`);
}

export function projectCommand() {
  const cmd = new Command("project").description("Manage projects");

  cmd
    .command("github-sync [name]")
    .description("Configure or run two-way GitHub issue/task status sync")
    .option("--enable", "Enable sync for the saved GitHub repository")
    .option("--disable", "Disable sync; keep imported tasks")
    .option("--status-label <status=label...>", "Map statuses to repository labels")
    .option("--config-only", "Save or inspect configuration without syncing")
    .action(async (name: string | undefined, opts) => {
      const client = createOrcClient();
      const resolved = await resolveProject(client, { project: name });
      if (!resolved) return;
      const { data: project, error } = await client.projects.get(resolved.id);
      if (error || !project) {
        console.error("Could not read project");
        process.exitCode = 1;
        return;
      }
      if (opts.enable && opts.disable) {
        console.error("Choose --enable or --disable");
        process.exitCode = 1;
        return;
      }
      if (opts.enable || opts.disable || opts.statusLabel) {
        const labels = { ...DEFAULT_GITHUB_STATUS_LABELS, ...project.github_sync?.status_labels };
        for (const mapping of (opts.statusLabel ?? []) as string[]) {
          const separator = mapping.indexOf("=");
          const status = TaskStatusSchema.safeParse(mapping.slice(0, separator));
          if (separator < 1 || !status.success) {
            console.error(`Invalid status mapping: ${mapping}`);
            process.exitCode = 1;
            return;
          }
          labels[status.data] = mapping.slice(separator + 1);
        }
        const config = GithubSyncConfigSchema.safeParse({
          enabled: opts.enable
            ? true
            : opts.disable
              ? false
              : (project.github_sync?.enabled ?? false),
          status_labels: labels,
        });
        if (!config.success) {
          console.error(config.error.issues.map((issue) => issue.message).join("; "));
          process.exitCode = 1;
          return;
        }
        const updated = await client.projects.update(project.id, { github_sync: config.data });
        if (updated.error) {
          console.error(updated.error.error);
          process.exitCode = 1;
          return;
        }
      }
      if (opts.configOnly || opts.disable) {
        const current = await client.projects.get(project.id);
        if (isJson()) return jsonOut(current.data);
        console.log(
          JSON.stringify(
            { config: current.data?.github_sync, state: current.data?.github_sync_state },
            null,
            2,
          ),
        );
        return;
      }
      const result = await client.projects.syncGithub(project.id);
      if (result.error || result.data?.error) process.exitCode = 1;
      if (isJson()) return jsonOut(result.data ?? result.error);
      console.log(
        result.error?.error ??
          result.data?.error ??
          `GitHub issues synced at ${result.data?.synced_at}`,
      );
    });

  cmd
    .command("list")
    .description("List projects")
    .option("--status <s>", "Filter by status")
    .option("-t, --tag <tag>", "Filter by tag")
    .option("-l, --limit <n>", "Max results (1-100)", "20")
    .option("--offset <n>", "Skip this many projects", "0")
    .action(async (opts) => {
      const client = createOrcClient();
      const { data, error } = await client.projects.list({
        status: opts.status,
        tag: opts.tag,
        limit: Number(opts.limit),
        offset: Number(opts.offset),
      });
      if (error) return commandError("Error:", error);
      const projects = data?.projects ?? [];
      const nextOffset = data?.next_offset ?? null;
      if (isJson()) return jsonOut({ projects, next_offset: nextOffset });
      if (projects.length === 0) return console.log("No projects found.");

      for (const p of projects) {
        const { data: summary } = await client.projects.summary(p.id);
        const icon = statusIcon(p.status);
        let line = `${icon} ${p.name.padEnd(18)} (${p.status})`;
        if (summary) {
          const taskTotal = summary.tasks.total;
          const reviewCount = summary.tasks.by_status.review ?? 0;
          const taskPart =
            reviewCount > 0 ? `${taskTotal} tasks (${reviewCount} review)` : `${taskTotal} tasks`;
          line += `  ${taskPart}  ${summary.memories} mems  ${summary.jobs} jobs`;
        }
        console.log(line);
      }
      if (nextOffset !== null) console.log(`More projects: --offset ${nextOffset}`);
    });

  cmd
    .command("add <name>")
    .description("Create a new project")
    .option("-d, --description <text>", "Project description")
    .option("--scope <s>", "Project scope")
    .option("--git-remote-url <url>", "Optional Git repository remote URL (without credentials)")
    .option("--tags <csv>", "Comma-separated tags")
    .action(async (name: string, opts) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
        return commandError("Invalid project name: only [a-zA-Z0-9_-] characters allowed.");
      }

      const client = createOrcClient();
      const tags = opts.tags ? opts.tags.split(",").map((t: string) => t.trim()) : undefined;
      const { data, error } = await client.projects.create({
        name,
        description: opts.description,
        scope: opts.scope,
        git_remote_url: opts.gitRemoteUrl,
        tags,
      });
      if (error) return commandError("Error:", error);
      if (isJson()) return jsonOut(data);

      const config = loadConfig();
      if (!config.activeProject) {
        const cfg = readConfigFile();
        cfg.activeProject = name;
        writeConfigFile(cfg);
      }

      console.log(`Created: ${data?.name} [${shortId(data?.id)}]`);
    });

  cmd
    .command("show [name]")
    .description("Show project details")
    .action(async (name?: string) => {
      const client = createOrcClient();
      const projectName = name ?? loadConfig().activeProject;
      if (!projectName) {
        return commandError("No project set. Use -p <name> or 'orc project use <name>'");
      }

      const { data: project, error } = await client.projects.getByName(projectName);
      if (error || !project) return commandError(`Project not found: ${projectName}`);

      const [summaryRes, tasksRes, jobsRes, memoriesRes] = await Promise.all([
        client.projects.summary(project.id),
        client.tasks.list({ project_id: project.id }),
        client.jobs.list({ project_id: project.id }),
        client.memories.list({ project_id: project.id, limit: 5 }),
      ]);

      const summary = summaryRes.data;
      const tasks = tasksRes.data?.tasks ?? [];
      const jobs = jobsRes.data?.jobs ?? [];
      const memories = memoriesRes.data?.memories ?? [];
      const totalMemories = memoriesRes.data?.total ?? 0;

      if (isJson())
        return jsonOut({
          project,
          summary: summary ?? null,
          tasks,
          jobs,
          memories,
        });

      console.log(`${project.name} (${project.status})`);
      if (project.description) console.log(`  ${project.description}`);
      if (project.git_remote_url) console.log(`  Git remote: ${project.git_remote_url}`);
      console.log();

      if (summary) {
        const byStatus = summary.tasks.by_status;
        const parts = Object.entries(byStatus)
          .filter(([, v]) => v > 0)
          .map(([k, v]) => `${k}: ${v}`);
        console.log(`Tasks (${summary.tasks.total})`);
        if (parts.length > 0) console.log(`  ${parts.join("  ")}`);
        console.log();
      }

      for (const t of tasks.slice(0, 10)) {
        const si = taskStatusIcon(t.status);
        const pi = priorityIcon(t.priority);
        console.log(`  ${si} ${pi} [${shortId(t.id)}] ${t.title.padEnd(36)} ${t.status}`);
      }
      if (tasks.length > 10) console.log(`  ... and ${tasks.length - 10} more`);
      console.log();

      console.log(`Jobs (${jobs.length})`);
      for (const j of jobs) {
        const trigger =
          j.trigger_type === "cron" && j.cron_expr ? `cron(${j.cron_expr})` : j.trigger_type;
        console.log(`  ● ${j.name.padEnd(20)} ${trigger}   runs:${j.run_count}`);
      }
      console.log();

      console.log(`Memories (${memories.length} of ${totalMemories}, most read)`);
      for (const m of memories) {
        console.log(`  • ${m.name.padEnd(32)} ${m.description.slice(0, 60)}`);
      }
    });

  cmd
    .command("use <name>")
    .description("Set active project")
    .option("--clear", "Unset active project")
    .action(async (name: string, opts) => {
      const cfg = readConfigFile();

      if (opts.clear) {
        delete cfg.activeProject;
        writeConfigFile(cfg);
        return console.log("Active project cleared");
      }

      const client = createOrcClient();
      const { data, error } = await client.projects.getByName(name);
      if (error || !data) return commandError(`Project not found: ${name}`);

      cfg.activeProject = name;
      writeConfigFile(cfg);
      if (isJson()) return jsonOut({ activeProject: name });
      console.log(`Active project: ${name}`);
    });

  cmd
    .command("update <name>")
    .description("Update a project")
    .option("--name <n>", "New name")
    .option("-d, --description <text>", "Description")
    .option("--status <s>", "Status (active/paused/archived)")
    .option("--scope <s>", "Scope")
    .option("--git-remote-url <url>", "Git repository remote URL (without credentials)")
    .option("--clear-git-remote-url", "Clear the optional Git remote URL")
    .option("--tags <csv>", "Comma-separated tags")
    .action(async (name: string, opts) => {
      if (opts.clearGitRemoteUrl && opts.gitRemoteUrl !== undefined)
        throw new Error("Use either --git-remote-url or --clear-git-remote-url");
      const client = createOrcClient();
      const { data: project, error: findErr } = await client.projects.getByName(name);
      if (findErr || !project) return commandError(`Project not found: ${name}`);

      const tags = opts.tags ? opts.tags.split(",").map((t: string) => t.trim()) : undefined;
      const { data, error } = await client.projects.update(project.id, {
        name: opts.name,
        description: opts.description,
        status: opts.status,
        scope: opts.scope,
        git_remote_url: opts.clearGitRemoteUrl ? null : opts.gitRemoteUrl,
        tags,
      });
      if (error) return commandError("Error:", error);
      if (isJson()) return jsonOut(data);
      console.log(`Updated: ${data?.name} [${shortId(data?.id)}]`);
    });

  cmd
    .command("archive <name>")
    .description("Archive a project")
    .action(async (name: string) => {
      const client = createOrcClient();
      const { data: project, error: findErr } = await client.projects.getByName(name);
      if (findErr || !project) return commandError(`Project not found: ${name}`);

      const { data, error } = await client.projects.update(project.id, {
        status: "archived",
      });
      if (error) return commandError("Error:", error);
      if (isJson()) return jsonOut(data);
      console.log(`Archived: ${data?.name} [${shortId(data?.id)}]`);
    });

  cmd
    .command("restore <name>")
    .description("Restore an archived project and cancel its scheduled deletion")
    .action(async (name: string) => {
      const client = createOrcClient();
      const { data: project, error: findErr } = await client.projects.getByName(name);
      if (findErr || !project) return commandError(`Project not found: ${name}`);

      const { data, error } = await client.projects.restore(project.id);
      if (error) return commandError("Error:", error);
      if (isJson()) return jsonOut(data);
      console.log(`Restored: ${data?.name} [${shortId(data?.id)}]`);
    });

  cmd
    .command("delete <name>")
    .description("Archive a project and schedule its permanent deletion (30 days by default)")
    .option("--now", "Delete permanently now instead of scheduling it")
    .action(async (name: string, opts: { now?: boolean }) => {
      const client = createOrcClient();
      const { data: project, error: findErr } = await client.projects.getByName(name);
      if (findErr || !project) return commandError(`Project not found: ${name}`);

      const { data, error } = await client.projects.delete(project.id, opts.now ? 0 : 30);
      if (error) return commandError("Error:", error);
      if (isJson()) return jsonOut(opts.now ? { deleted: project.id, name } : data);
      if (opts.now) return console.log(`Deleted project: ${name} [${shortId(project.id)}]`);
      console.log(
        `Scheduled deletion of ${name} [${shortId(project.id)}] in 30 days; ` +
          `restore with: orc project update ${name} --status active`,
      );
    });

  return cmd;
}
