// SQLite matches expression indexes by syntax. Keep the projection and its
// index together so lists and scheduler sweeps never read transcript bodies.
const textField = (path: string) =>
  `CASE WHEN json_valid(data) THEN CASE WHEN json_type(data, '$.${path}') = 'text'
    THEN json_extract(data, '$.${path}') END END`;

const common = {
  agent: textField("config.agent"),
  backend: textField("backend"),
  runtimeId: textField("runtimeId"),
  runtimeModel: textField("runtimeModel"),
  model: textField("config.model"),
  sourceId: textField("sourceId"),
  host: textField("host"),
  projectId: textField("projectId"),
  spawnedFrom: textField("spawnedBy.sessionId"),
};
const chats = {
  assistantId: textField("assistant.id"),
  resumed:
    "CASE WHEN json_valid(data) THEN json_type(data, '$.importedMessages') IS NOT NULL ELSE 0 END",
};
const sessions = {
  cwd: textField("cwd"),
  hidden: "CASE WHEN json_valid(data) THEN json_extract(data, '$.hidden') IS 1 ELSE 0 END",
  queued:
    "CASE WHEN json_valid(data) THEN json_extract(data, '$.spawnedBy.prompt') IS NOT NULL ELSE 0 END",
};
const sendAt = `CASE WHEN json_valid(data) THEN CASE WHEN json_type(data, '$.issueStart.sendAt') = 'integer'
  THEN json_extract(data, '$.issueStart.sendAt') END END`;

function columns(fields: Record<string, string>) {
  return Object.entries({ ...common, ...fields })
    .map(([alias, expression]) => `${expression} AS ${alias}`)
    .join(", ");
}

export const chatSummary = {
  expressions: [
    ...Object.values(common),
    ...Object.values(chats),
    ...Object.values(sessions),
    sendAt,
  ],
  assistantId: chats.assistantId,
  spawnedFrom: common.spawnedFrom,
  chats: columns(chats),
  sessions: columns(sessions),
  hidden: sessions.hidden,
  queued: sessions.queued,
  sendAt,
};
