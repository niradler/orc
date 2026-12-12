import { getSqlite } from "@orc/db/client";

interface Scope {
  chatKey: string;
  projectId: string;
}
type Excerpt = { ref: string; body: string; author: string | null; role: string };

export function recallChannel(scope: Scope, session: string, query: string, explicit = false) {
  const entries = getSqlite()
    .query<Excerpt, [string, string, string]>(`
 SELECT coalesce(m.platform_msg_id,m.id) AS ref, m.role,
 substr(json_extract(m.metadata,'$.sender'),1,60) AS author,
 substr(m.text,1,1600)||char(10)||substr(coalesce(json_extract(m.metadata,'$.channelHistory'),json_extract(m.metadata,'$.channelContext'),''),1,1600) AS body
 FROM bridge_messages m JOIN gateway_sessions s ON s.id=m.gateway_session_id AND s.chat_id=m.chat_id
 WHERE m.chat_id=? AND s.id=? AND s.project_id=? AND m.role IN ('user','assistant')
 AND coalesce(json_extract(m.metadata,'$.channelDelivery.state'),'accepted')='accepted'
 ORDER BY m.created_at DESC,m.rowid DESC LIMIT 500`)
    .all(scope.chatKey, session, scope.projectId);
  const terms = [
    ...new Set(
      query
        .slice(0, 512)
        .toLowerCase()
        .match(/[\p{L}\p{N}_-]+/gu) ?? [],
    ),
  ]
    .filter((t) => explicit || t.length > 3)
    .slice(0, 12);
  const excerpts = entries.map(({ body, author, ref, role }) => {
    const content = body.trim().replace(/\s+/gu, " ");
    const lower = content.toLowerCase();
    const hit = terms.find((t) => lower.includes(t));
    const start = Math.max(0, hit ? lower.indexOf(hit) - 90 : 0);
    return {
      hit: !!hit,
      text: `[msg:${ref}] ${role === "assistant" ? "ORC" : author || "User"} · ${start ? "…" : ""}${content.slice(start, start + 330)}${content.length > start + 330 ? "…" : ""}`,
    };
  });
  const hits = excerpts.filter((e) => e.hit);
  const selected = (hits.length || explicit ? hits : excerpts).slice(0, 8);
  return [
    ...selected.map((e) => e.text),
    ...(!selected.length && explicit ? ["No matching excerpts."] : []),
    "Partial history. Only excerpts from the last 500 recorded messages in this conversation are available. Earlier or missed messages may be absent.",
  ].join("\n");
}

export function projectTasks(project: string, filter: string) {
  const terms = filter.slice(0, 150).match(/[\p{L}\p{N}_]+/gu) ?? [];
  const columns =
    "SELECT t.id,substr(t.title,1,150) AS title,t.status FROM tasks t WHERE t.project_id=?";
  const tasks = terms.length
    ? getSqlite()
        .query<{ id: string; title: string; status: string }, [string, string, string]>(
          `${columns} AND (t.id=? OR t.id IN (SELECT id FROM tasks_fts WHERE tasks_fts MATCH ?)) ORDER BY t.updated_at DESC LIMIT 12`,
        )
        .all(project, filter.trim(), terms.map((t) => `"${t}"`).join(" "))
    : getSqlite()
        .query<{ id: string; title: string; status: string }, [string]>(
          `${columns} ORDER BY t.updated_at DESC LIMIT 12`,
        )
        .all(project);
  return (
    tasks.map((t) => `[${t.id}] ${t.status} · ${t.title}`).join("\n") ||
    "No matching tasks in this project."
  );
}
