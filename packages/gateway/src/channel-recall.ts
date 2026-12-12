import { getSqlite } from "@orc/db/client";

interface Scope {
  chatKey: string;
  projectId: string;
}
type Excerpt = { ref: string; body: string; author: string | null; role: string };

/** Read only messages addressed to this conversation. Never query provider or panel transcripts. */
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
  const matches = entries.map(({ body, author, ref, role }, index) => {
    const content = body.trim().replace(/\s+/gu, " ");
    const lower = content.toLowerCase();
    const hits = terms.filter((t) => lower.includes(t));
    const focus = hits.length ? lower.indexOf(hits[0] ?? "") : 0;
    const start = Math.max(0, focus - 90);
    const evidence = /\b(decided|agreed|approved|pending|blocked|todo|decision)\b|[?？]/iu.test(
      content,
    );
    return {
      index,
      score: hits.length * 3 + (evidence && !explicit ? 1 : 0),
      text: `[msg:${ref}] ${role === "assistant" ? "ORC" : author || "User"} · ${start ? "…" : ""}${content.slice(start, start + 330)}${content.length > start + 330 ? "…" : ""}`,
    };
  });
  const recent = explicit ? 0 : 6;
  const relevant = matches
    .slice(recent)
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, explicit ? 8 : 5);
  const selected = [...matches.slice(0, recent), ...relevant].sort((a, b) => b.index - a.index);
  return [
    ...selected.map((e) => e.text),
    ...(!selected.length && explicit ? ["No matching excerpts."] : []),
    "Partial history. Only excerpts from the last 500 recorded messages in this conversation are available. Earlier or missed messages may be absent.",
  ].join("\n");
}

export function projectTasks(project: string, filter: string) {
  const tasks = getSqlite()
    .query<{ id: string; title: string; status: string }, [string, string, string]>(
      "SELECT id,substr(title,1,150) AS title,status FROM tasks WHERE project_id=? AND (instr(lower(title),lower(?))>0 OR id=?) ORDER BY updated_at DESC LIMIT 12",
    )
    .all(project, filter.slice(0, 150), filter);
  return (
    tasks.map((t) => `[${t.id}] ${t.status} · ${t.title}`).join("\n") ||
    "No matching tasks in this project."
  );
}
