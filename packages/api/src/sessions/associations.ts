import { NotFoundError, ValidationError } from "@orc/core/errors";
import { githubIssueReference, githubPullReference } from "@orc/core/github-sync";
import type { SessionAssociation } from "@orc/core/session-messages";
import { getDb, getSqlite } from "@orc/db/client";
import { MonitorStore } from "@orc/db/monitors";
import { session_meta, tasks } from "@orc/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import type { ResolvedSession } from "./resolve.js";

function sessionMetaAliases(session: ResolvedSession): string[] {
  return [...new Set([session.canonicalId, session.chatId, session.liveId])].filter(
    (id): id is string => id !== null,
  );
}

type SessionAssociationRow = { kind: typeof session_meta.$inferSelect.kind; id: string };

export function listSessionAssociations(session: ResolvedSession): SessionAssociationRow[] {
  return getDb()
    .selectDistinct({ kind: session_meta.kind, id: session_meta.target_id })
    .from(session_meta)
    .where(inArray(session_meta.session_id, sessionMetaAliases(session)))
    .orderBy(session_meta.target_id)
    .all();
}

export function updateSessionAssociation(
  session: ResolvedSession,
  { target, action = "attach" }: SessionAssociation,
): void {
  const db = getDb();
  const targetId =
    target.kind === "task"
      ? target.id
      : target.kind === "github_pr"
        ? githubPullReference(target.url)?.url
        : githubIssueReference(target.url);
  if (!targetId) throw new ValidationError("Enter a valid GitHub URL");
  const matchingAssociation = and(
    eq(session_meta.kind, target.kind),
    eq(session_meta.target_id, targetId),
    inArray(session_meta.session_id, sessionMetaAliases(session)),
  );
  getSqlite()
    .transaction(() => {
      if (action === "detach") {
        if (target.kind === "github_pr") {
          const monitors = new MonitorStore(getSqlite());
          for (const monitor of monitors.list(session.canonicalId, session.gateway?.id)) {
            if (
              monitor.source.kind === "github_pr" &&
              monitor.source.url === targetId &&
              (monitor.state === "active" || monitor.state === "paused")
            )
              monitors.control(monitor.id, "stop", "session detach");
          }
        }
        db.delete(session_meta).where(matchingAssociation).run();
        return;
      }
      if (target.kind === "task") {
        const task = db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, targetId)).get();
        if (!task) throw new NotFoundError("Task", targetId);
      }
      if (!db.select().from(session_meta).where(matchingAssociation).get()) {
        db.insert(session_meta)
          .values({ kind: target.kind, target_id: targetId, session_id: session.canonicalId })
          .run();
      }
    })
    .immediate();
}
