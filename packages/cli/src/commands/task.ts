import type { GithubTaskSync } from "@orcai/core/github-sync";
import { shortId } from "@orcai/core/ids";
import { createOrcClient } from "@orcai/sdk/client";
import { Command } from "commander";
import { moveTask } from "../move-task.js";
import { commandError, isJson, jsonErr, jsonOut } from "../output.js";
import { resolveRemoteBase } from "../remote-target.js";
import { resolveProject } from "./project.js";

async function resolveTaskId(
  client: ReturnType<typeof createOrcClient>,
  input: string,
): Promise<string | null> {
  if (input.length === 26) return input;
  const { data, error } = await client.tasks.list({ limit: 100 });
  if (error) {
    if (isJson()) jsonErr(error);
    commandError("Error:", error);
    return null;
  }
  const match = (data?.tasks ?? []).find((t) => t.id.endsWith(input) || t.id === input);
  if (!match) {
    if (isJson()) jsonErr(`Task not found: ${input}`);
    commandError(`Task not found: ${input}`);
    return null;
  }
  return match.id;
}

export function taskCommand() {
  const cmd = new Command("task").description("Manage tasks");

  cmd
    .command("list")
    .description("List tasks")
    .option("-p, --project <name>", "Filter by project name")
    .option("--no-project", "Show all tasks across projects")
    .option("-s, --status <status>", "Filter by status")
    .option("-t, --tag <tag>", "Filter by tag")
    .option("-l, --limit <n>", "Max results", "20")
    .option("--flat", "Disable status grouping")
    .action(async (opts) => {
      const client = createOrcClient();

      // Resolve project (default to active project)
      const noProject = opts.project === false;
      const project = noProject
        ? null
        : await resolveProject(client, { project: opts.project, noProject });

      const { data, error } = await client.tasks.list({
        ...(project ? { project_id: project.id } : {}),
        status: opts.status,
        tag: opts.tag,
        limit: Number(opts.limit),
      });
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      const tasks = data?.tasks ?? [];
      if (isJson()) return jsonOut({ tasks, project: project?.name ?? null });
      if (tasks.length === 0) return console.log("No tasks found.");

      // Build project name map for cross-project view
      const projectNames = new Map<string, string>();
      if (noProject) {
        const { data: projData } = await client.projects.list({ limit: 100 });
        for (const p of projData?.projects ?? []) {
          projectNames.set(p.id, p.name);
        }
      } else if (project) {
        console.log(color(project.name, "1")); // bold
        console.log();
      }

      const showProject = noProject;

      if (opts.status || opts.flat) {
        // Flat list
        for (const t of tasks) {
          const line = formatTask(t, showProject ? projectNames : undefined);
          console.log(line);
        }
      } else {
        // Group by status
        const preferred = ["review", "changes_requested", "doing", "blocked", "todo"];
        const groups = new Map<string, typeof tasks>();
        for (const t of tasks) {
          const list = groups.get(t.status) ?? [];
          list.push(t);
          groups.set(t.status, list);
        }
        const statusOrder = [
          ...preferred,
          ...[...groups.keys()].filter((s) => !preferred.includes(s)),
        ];

        for (const status of statusOrder) {
          const group = groups.get(status);
          if (!group || group.length === 0) continue;

          const header = `── ${status} (${group.length}) `;
          console.log(colorStatus(header.padEnd(50, "─"), status));
          for (const t of group) {
            console.log(formatTask(t, showProject ? projectNames : undefined));
          }
          console.log();
        }
      }
    });

  cmd
    .command("add <title>")
    .description("Create a new task")
    .option("-p, --project <name>", "Project name")
    .option("--no-project", "Create without project")
    .option("--priority <p>", "Priority (low/normal/high/critical)", "normal")
    .option("-b, --body <text>", "Task body")
    .option("--skill <name>", "Skill for agent execution (e.g. orc-sdlc)")
    .option("--backend <backend>", "Agent backend (claude|codex|cursor)")
    .option("--model <model>", "Model override for the agent (e.g. gpt-5.4)")
    .option("--flow <name>", "Flow graph to run (default: orc-default)")
    .action(async (title: string, opts) => {
      const client = createOrcClient();
      const noProject = opts.project === false;
      const project = noProject
        ? null
        : await resolveProject(client, { project: opts.project, noProject });
      const { data, error } = await client.tasks.create({
        title,
        body: opts.body,
        ...(project ? { project_id: project.id } : {}),
        priority: opts.priority,
        skill_name: opts.skill,
        ...(opts.backend ? { agent_backend: opts.backend } : {}),
        ...(opts.model ? { agent_model: opts.model } : {}),
        ...(opts.flow ? { flow_name: opts.flow } : {}),
      });
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      if (isJson()) return jsonOut(data);
      console.log(`Created: [${shortId(data?.id)}] ${data?.title}`);
    });

  cmd
    .command("done <id>")
    .description("Mark task as done (accepts full ULID or last-6 suffix)")
    .action(async (id: string) => {
      const client = createOrcClient();
      const full = await resolveTaskId(client, id);
      if (!full) return;
      const { data, error } = await client.tasks.update(full, {
        status: "done",
      });
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      if (isJson()) return jsonOut(data);
      console.log(`Done: [${shortId(data?.id)}] ${data?.title}`);
    });

  cmd
    .command("review <id>")
    .description("Submit task for review")
    .action(async (id: string) => {
      const client = createOrcClient();
      const full = await resolveTaskId(client, id);
      if (!full) return;
      const { data, error } = await client.tasks.update(full, {
        status: "review",
      });
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      if (isJson()) return jsonOut(data);
      console.log(`In review: [${shortId(data?.id)}] ${data?.title}`);
    });

  cmd
    .command("approve <id>")
    .description("Approve a task in review (HITL)")
    .option("-c, --comment <text>", "Optional comment to add")
    .action(async (id: string, opts) => {
      const client = createOrcClient();
      const full = await resolveTaskId(client, id);
      if (!full) return;
      const { data: task, error: getErr } = await client.tasks.get(full);
      if (getErr) {
        if (isJson()) return jsonErr(getErr);
        return commandError("Error:", getErr);
      }
      if (task?.status !== "review") {
        return commandError(`Task is not in review (current: ${task?.status})`);
      }
      const { data, error } = await client.tasks.update(full, {
        status: "done",
      });
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      if (opts.comment) await client.tasks.addComment(full, opts.comment, "human");
      if (isJson()) return jsonOut(data);
      console.log(`Approved: [${shortId(data?.id)}] ${data?.title}`);
    });

  cmd
    .command("reject <id>")
    .description("Reject a task in review, request changes (HITL)")
    .option("-r, --reason <text>", "Reason for rejection")
    .action(async (id: string, opts) => {
      const client = createOrcClient();
      const full = await resolveTaskId(client, id);
      if (!full) return;
      const { data: task, error: getErr } = await client.tasks.get(full);
      if (getErr) {
        if (isJson()) return jsonErr(getErr);
        return commandError("Error:", getErr);
      }
      if (task?.status !== "review") {
        return commandError(`Task is not in review (current: ${task?.status})`);
      }
      const { data, error } = await client.tasks.update(full, {
        status: "changes_requested",
      });
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      if (opts.reason) await client.tasks.addComment(full, opts.reason, "human");
      if (isJson()) return jsonOut(data);
      console.log(`Changes requested: [${shortId(data?.id)}] ${data?.title}`);
    });

  cmd
    .command("comment <id> <text>")
    .description("Add a comment to a task")
    .option("--author <name>", "Comment author", "human")
    .action(async (id: string, text: string, opts) => {
      const client = createOrcClient();
      const full = await resolveTaskId(client, id);
      if (!full) return;
      const { data, error } = await client.tasks.addComment(full, text, opts.author);
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      if (isJson()) return jsonOut(data);
      console.log(`Comment added to [${shortId(full)}] by ${data?.author}`);
    });

  cmd
    .command("show <id>")
    .description("Show task details")
    .option("--no-comments", "Hide the comments section")
    .action(async (id: string, opts) => {
      const client = createOrcClient();
      const full = await resolveTaskId(client, id);
      if (!full) return;
      const { data: task, error } = await client.tasks.get(full);
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      if (!task) return commandError("Task not found");

      // Early JSON return with links
      if (isJson()) {
        const { data: linkData } = await client.tasks.listLinks(full);
        const links = linkData?.links ?? [];
        if (!opts.comments) return jsonOut({ ...task, links });
        const { data: commentData } = await client.tasks.listComments(full);
        return jsonOut({
          ...task,
          links,
          comments: commentData?.comments ?? [],
        });
      }

      const label = (l: string, v: string | null | undefined) => {
        if (v != null) console.log(`  ${color(l.padEnd(14), "2")} ${v}`);
      };

      console.log();
      console.log(
        `  ${colorStatus(statusIcon(task.status), task.status)} ${color(task.title, "1")}`,
      );
      console.log();
      label("ID", task.id);
      label("Status", `${statusIcon(task.status)} ${task.status}`);
      label("Priority", `${priorityIcon(task.priority)} ${task.priority}`);
      label("Progress", `${task.progress}%`);
      label("Project", task.project_id ?? undefined);
      label("Tags", task.tags?.join(", ") ?? undefined);
      label("Due", task.due_at ?? undefined);
      label("Author", task.author);
      label("Claimed by", task.claimed_by ?? undefined);
      label("Created", task.created_at);
      label("Updated", task.updated_at);

      if (task.body) {
        console.log();
        console.log(`  ${color("Body", "2")}`);
        console.log(`  ${task.body}`);
      }

      // Show links if any
      const { data: linkData } = await client.tasks.listLinks(full);
      const links = linkData?.links ?? [];
      if (links.length > 0) {
        console.log();
        console.log(`  ${color("Links", "2")}`);
        for (const link of links) {
          const target = link.from_task_id === full ? link.to_task_id : link.from_task_id;
          console.log(`    ${link.link_type} → [${shortId(target)}]`);
        }
      }

      if (opts.comments) {
        const { data: commentData } = await client.tasks.listComments(full);
        const comments = commentData?.comments ?? [];
        if (comments.length > 0) {
          console.log();
          console.log(`  ${color(`Comments (${comments.length})`, "2")}`);
          for (const comment of comments) {
            console.log(`    ${color(`${comment.author} · ${comment.created_at}`, "2")}`);
            for (const line of comment.content.split("\n")) console.log(`    ${line}`);
          }
        }
      }
      console.log();
    });

  cmd
    .command("update <id>")
    .description("Update a task")
    .option("--title <t>", "New title")
    .option("--body <text>", "New body")
    .option(
      "--status <s>",
      "New status (todo/doing/review/changes_requested/blocked/done/cancelled)",
    )
    .option("--priority <p>", "Priority (low/normal/high/critical)")
    .option("--progress <n>", "Progress (0-100)")
    .option("--tags <csv>", "Comma-separated tags")
    .option("-p, --project <name>", "Move to project")
    .option("--no-project", "Remove from project")
    .option("--skill <name>", "Skill for agent execution")
    .option("--flow <name>", "Flow graph to run")
    .action(async (id: string, opts) => {
      const client = createOrcClient();
      const full = await resolveTaskId(client, id);
      if (!full) return;

      const updates: Record<string, unknown> = {};
      if (opts.title) updates.title = opts.title;
      if (opts.body) updates.body = opts.body;
      if (opts.status) updates.status = opts.status;
      if (opts.priority) updates.priority = opts.priority;
      if (opts.progress !== undefined && opts.progress !== true)
        updates.progress = Number(opts.progress);
      if (opts.tags) updates.tags = (opts.tags as string).split(",").map((t: string) => t.trim());
      if (opts.skill) updates.skill_name = opts.skill;
      if (opts.flow) updates.flow_name = opts.flow;

      // Handle project option
      const noProject = opts.project === false;
      if (noProject) {
        updates.project_id = null;
      } else if (typeof opts.project === "string") {
        const project = await resolveProject(client, {
          project: opts.project,
          noProject: false,
        });
        if (project) updates.project_id = project.id;
      }

      if (Object.keys(updates).length === 0) {
        return commandError("No updates specified. Use --help to see options.");
      }

      const { data, error } = await client.tasks.update(full, updates);
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      if (isJson()) return jsonOut(data);
      console.log(`Updated: [${shortId(data?.id)}] ${data?.title}`);
    });

  cmd
    .command("move <id>")
    .description("Move a task to another ORC. --to is an API base URL or host:port (ORC_API_BASE).")
    .requiredOption("--to <target>", "Destination API base, for example https://orc.example.com")
    .option("--to-secret <secret>", "Destination bearer token (defaults to ORC_TO_SECRET)")
    .action(async (id: string, opts: { to: string; toSecret?: string }) => {
      const source = createOrcClient({ source: "cli" });
      const full = await resolveTaskId(source, id);
      if (!full) return;
      let baseUrl: string;
      try {
        baseUrl = resolveRemoteBase(opts.to);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isJson()) return jsonErr(message);
        console.error(`Error: ${message}`);
        process.exitCode = 1;
        return;
      }
      const destination = createOrcClient({
        baseUrl,
        source: "cli",
        secret: opts.toSecret ?? process.env.ORC_TO_SECRET ?? "",
        actor: {},
      });
      try {
        const result = await moveTask({ source, destination, taskId: full });
        if (!result.source_deleted) process.exitCode = 1;
        if (isJson()) return jsonOut(result);
        console.log(
          `${result.source_deleted ? "Moved" : "Copied"} ${shortId(full)} to ${baseUrl}${result.project_name ? ` (${result.project_name})` : ""}`,
        );
        if (!result.source_deleted)
          console.error(`Imported, but the source task was not deleted: ${result.delete_error}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isJson()) return jsonErr(message);
        console.error(`Error: ${message}`);
        process.exitCode = 1;
      }
    });

  cmd
    .command("delete <id>")
    .description("Delete a task")
    .action(async (id: string) => {
      const client = createOrcClient();
      const full = await resolveTaskId(client, id);
      if (!full) return;
      const { error } = await client.tasks.delete(full);
      if (error) {
        if (isJson()) return jsonErr(error);
        return commandError("Error:", error);
      }
      if (isJson()) return jsonOut({ deleted: full });
      console.log(`Deleted: [${shortId(full)}]`);
    });

  return cmd;
}

function color(text: string, code: string): string {
  return process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text;
}

const STATUS_COLORS: Record<string, string> = {
  review: "33",
  changes_requested: "33",
  doing: "36",
  blocked: "31",
  todo: "2",
  done: "32",
  cancelled: "2",
};

function colorStatus(text: string, status: string): string {
  return color(text, STATUS_COLORS[status] ?? "0");
}

function statusIcon(status: string): string {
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

function formatTask(
  t: {
    id: string;
    title: string;
    status: string;
    priority: string;
    project_id?: string | null;
    github_sync?: GithubTaskSync | null;
  },
  projectNames?: Map<string, string>,
): string {
  const si = statusIcon(t.status);
  const pi = priorityIcon(t.priority);
  const id = shortId(t.id);
  const title = t.title.length > 40 ? `${t.title.slice(0, 39)}…` : t.title;
  let line = `  ${colorStatus(si, t.status)} ${pi} [${id}] ${title.padEnd(40)}`;
  if (t.github_sync)
    line += `  GitHub #${t.github_sync.number}${t.github_sync.error ? " (sync error)" : t.status !== t.github_sync.status ? " (status pending)" : ""}`;
  if (projectNames && t.project_id) {
    line += `  ${color(projectNames.get(t.project_id) ?? shortId(t.project_id), "2")}`;
  }
  return line;
}
