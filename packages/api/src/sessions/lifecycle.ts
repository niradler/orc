import { type HostRuntime, hostRuntime, LOCAL_HOST } from "@orcai/core/exec-host";
import { readRegistrations } from "@orcai/core/live-session";
import type { SessionAdapter, SessionRecord } from "./types.js";

export async function lifecycleRecords(
  dir?: string,
  runtime: HostRuntime = hostRuntime(LOCAL_HOST),
): Promise<SessionRecord[]> {
  return Promise.all(
    readRegistrations(dir).map(async (record) => {
      const alive = await runtime.processAlive(record.pid);
      return {
        backend: record.backend,
        externalId: record.externalId,
        title: record.title,
        ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
        ...(record.project !== undefined ? { project: record.project } : {}),
        ...(record.transcriptPath !== undefined ? { transcriptPath: record.transcriptPath } : {}),
        pid: record.pid,
        status: alive ? record.status : "stopped",
        ...(record.waiting !== undefined ? { pendingHuman: record.waiting === true && alive } : {}),
        createdAt: new Date(record.createdAt),
        lastActivityAt: new Date(record.updatedAt),
      };
    }),
  );
}

export function withLifecycle(
  adapter: SessionAdapter,
  dir?: string,
  runtime: HostRuntime = hostRuntime(LOCAL_HOST),
): SessionAdapter {
  return {
    ...adapter,
    async list(known, changed) {
      const records = new Map(
        (await adapter.list(known, changed)).map((record) => [record.externalId, record]),
      );
      for (const live of await lifecycleRecords(dir, runtime)) {
        if (live.backend !== adapter.backend) continue;
        const previous = records.get(live.externalId);
        const keepNativeStatus =
          previous !== undefined &&
          live.status !== "stopped" &&
          (adapter.backend === "codex" ||
            (adapter.backend === "claude" && previous.status !== "stopped"));
        records.set(live.externalId, {
          ...previous,
          ...live,
          status: keepNativeStatus ? previous.status : live.status,
          title: previous?.title ?? live.title,
          transcriptPath:
            previous?.transcriptPath !== undefined
              ? previous.transcriptPath
              : (live.transcriptPath ?? null),
          lastActivityAt: new Date(
            Math.max(previous?.lastActivityAt.getTime() ?? 0, live.lastActivityAt.getTime()),
          ),
          ...((live.pendingHuman === undefined || previous?.waitingFor) &&
          previous?.pendingHuman !== undefined
            ? { pendingHuman: previous.pendingHuman }
            : {}),
        });
      }
      return [...records.values()];
    },
  };
}
