import { type FlowDefinition, parseFlowDefinition } from "@orcai/core/flow";
import { z } from "zod";

const envelope = z.strictObject({
  format: z.literal("orc-flow-v1"),
  definition: z.record(z.string(), z.unknown()),
});
export const maxFlowBytes = 480 * 1024;

export function readFlowFile(raw: string): FlowDefinition {
  if (new TextEncoder().encode(raw).length > maxFlowBytes)
    throw Error("Flow file exceeds 480 KiB.");
  const file = envelope.safeParse(JSON.parse(raw));
  if (!file.success) throw Error("Choose an ORC flow v1 JSON file.");
  const parsed = parseFlowDefinition(file.data.definition, true);
  if (!parsed.ok) throw Error(parsed.errors.slice(0, 3).join(" "));
  const def = parsed.definition;
  for (const node of Object.values(def.nodes)) {
    if (
      !["agent", "terminal", "human", "gate", "timer"].includes(node.kind) ||
      (node.kind === "agent" && node.agent !== "$assistant") ||
      node.command ||
      (node.agent && node.agent !== "$assistant") ||
      node.backend ||
      node.model ||
      node.skill ||
      node.reference_hash ||
      node.job_id ||
      node.flow_id ||
      node.channel ||
      node.task_status ||
      node.inputs ||
      node.vars
    )
      throw Error(
        "Only isolated Assistant, decision, timer and terminal steps without local bindings are portable.",
      );
  }
  if (
    /(?:[a-z]:\\\\|\/(?:home|Users|root|var|etc)\/|-----BEGIN .*PRIVATE KEY|Bearer\s+\S+|(?:password|api[_-]?key|token|secret)\s*[:=]\s*\S+|https?:\/\/[^/\s]+:[^/\s]+@)/i.test(
      JSON.stringify(def),
    )
  )
    throw Error("Remove credentials and local paths before sharing.");
  return def;
}

export function flowFile(definition: FlowDefinition) {
  const raw = JSON.stringify({ format: "orc-flow-v1", definition }, null, 2);
  readFlowFile(raw);
  return raw;
}
