import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentGoalUpdate } from "./types.js";

const normalize = (text: unknown) =>
  typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";

/** Claude reports `/goal` progress only in its session transcript, never in the event stream. */
export function claudeGoalStatus(transcript: string, objective: string): AgentGoalUpdate {
  const wanted = normalize(objective);
  for (const line of transcript.split("\n").reverse()) {
    if (!line.includes('"goal_status"')) continue;
    let goal: Record<string, unknown> | undefined;
    try {
      goal = (JSON.parse(line) as { attachment?: Record<string, unknown> }).attachment;
    } catch {
      continue;
    }
    if (goal?.type !== "goal_status" || normalize(goal.condition) !== wanted) continue;
    const reason = normalize(goal.reason);
    return {
      status: goal.failed
        ? "blocked"
        : !goal.met
          ? "active"
          : goal.sentinel
            ? "paused"
            : "complete",
      ...(reason ? { reason } : {}),
    };
  }
  return { status: "unavailable" };
}

export async function readClaudeGoal(
  configDirectory: string,
  sessionId: string,
  objective: string,
): Promise<AgentGoalUpdate> {
  const projects = join(configDirectory, "projects");
  let update: AgentGoalUpdate = { status: "unavailable" };
  // The transcript is written behind the event stream.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await Bun.sleep(200);
    for (const project of await readdir(projects).catch(() => [])) {
      const text = await readFile(join(projects, project, `${sessionId}.jsonl`), "utf8").catch(
        () => undefined,
      );
      if (text !== undefined) update = claudeGoalStatus(text, objective);
    }
    if (update.status !== "active" && update.status !== "unavailable") break;
  }
  return update;
}
