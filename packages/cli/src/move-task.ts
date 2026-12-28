import { isDeepStrictEqual } from "node:util";
import type { ImportResult } from "@orcai/core/project-bundle";
import { ImportResultSchema } from "@orcai/core/project-bundle";
import type { createOrcClient } from "@orcai/sdk/client";

type Client = ReturnType<typeof createOrcClient>;

export type MoveTaskResult = ImportResult & {
  task_id: string;
  source_deleted: boolean;
  delete_error?: string;
};

export async function moveTask(input: {
  source: Client;
  destination: Client;
  taskId: string;
}): Promise<MoveTaskResult> {
  const exported = await input.source.transfer.exportTask(input.taskId);
  if (exported.error || !exported.data) throw new Error(exported.error?.error ?? "Export failed");
  const imported = await input.destination.transfer.importBundle(exported.data);
  if (imported.error || !imported.data) throw new Error(imported.error?.error ?? "Import failed");
  const receipt = ImportResultSchema.parse(imported.data);
  const original = exported.data;
  if (
    receipt.counts.tasks !== 1 ||
    receipt.skipped.length ||
    receipt.counts.comments !== original.comments.length
  )
    throw new Error("Incomplete import. Source retained. Check destination links and comments.");
  const copy = await input.destination.transfer.exportTask(input.taskId);
  if (
    !copy.data ||
    !isDeepStrictEqual(
      copy.data.tasks,
      original.tasks.map((task) => ({ ...task, auto_start: false })),
    ) ||
    copy.data.project?.id !== receipt.project_id ||
    !isDeepStrictEqual(
      copy.data.comments.map((item) => JSON.stringify(item)).sort(),
      original.comments.map((item) => JSON.stringify(item)).sort(),
    )
  )
    throw new Error("Could not verify the destination copy. Source retained.");
  const current = await input.source.transfer.exportTask(input.taskId);
  if (
    !current.data ||
    !isDeepStrictEqual({ ...current.data, exported_at: original.exported_at }, original)
  )
    throw new Error("Source changed during transfer. Both copies retained.");
  const removed = await input.source.tasks.delete(input.taskId);
  return {
    ...imported.data,
    task_id: exported.data.tasks[0]?.id ?? input.taskId,
    source_deleted: !removed.error,
    ...(removed.error ? { delete_error: removed.error.error } : {}),
  };
}
