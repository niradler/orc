import type { FactoryContext, FactoryResult } from "@orcai/core/factory";
import type { FlowNode } from "@orcai/core/flow";
import { readReport, recordReport } from "./factory-agent-ledger.js";
import { resolveFactoryAgent } from "./factory-agent-profile.js";

export function readFactoryReport(stepId: string) {
  return readReport(stepId);
}

export function reportFactoryOutcome(input: unknown, sessionId?: string | null) {
  return recordReport(input, sessionId);
}

export function validateFactoryAgent(node: FlowNode, projectId: string): string[] {
  try {
    resolveFactoryAgent(node, projectId);
    return [];
  } catch (error) {
    return [error instanceof Error ? error.message : "Could not load agent profile"];
  }
}

export function freezeFactoryAgent(node: FlowNode, projectId: string): FlowNode {
  const { backend, model, hash } = resolveFactoryAgent(node, projectId);
  return { ...node, backend, model, reference_hash: hash };
}

export async function executeFactoryAgent(ctx: FactoryContext): Promise<FactoryResult> {
  const received = readReport(ctx.step_id);
  if (received) return received;
  const { runFactoryWorker } = await import("./factory-worker.js");
  return runFactoryWorker(ctx);
}
