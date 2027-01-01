/** `shell` is a run started from a session's shell; `app` is a launch the provider's own app recorded. */
export type NativeStarter = { kind: "app" | "shell"; id: string };

const SHELL = "shell:";

// Only this file knows how gateway_sessions.native_starter_id is stored.
export function formatNativeStarter(link: NativeStarter): string {
  return link.kind === "shell" ? `${SHELL}${link.id}` : link.id;
}

export function parseNativeStarter(value: string): NativeStarter {
  return value.startsWith(SHELL)
    ? { kind: "shell", id: value.slice(SHELL.length) }
    : { kind: "app", id: value };
}

/** A recorded link stays when nothing is reported and never changes kind. */
export function mergeNativeStarter(stored: string | null, reported: NativeStarter | null) {
  if (!reported) return stored;
  if (stored && parseNativeStarter(stored).kind !== reported.kind) return stored;
  return formatNativeStarter(reported);
}

export const isShellStartedSql = (child: string) =>
  `(substr(${child}.native_starter_id,1,${SHELL.length})='${SHELL}')`;

// Both conditions are needed so that either side of the join can use its index.
export const nativeStarterJoinSql = (child: string, starter: string) => `
  ${child}.native_starter_id IN (${starter}.runtime_session_id, '${SHELL}'||${starter}.runtime_session_id)
  AND ${starter}.runtime_session_id=CASE WHEN ${isShellStartedSql(child)}
    THEN substr(${child}.native_starter_id,${SHELL.length + 1}) ELSE ${child}.native_starter_id END`;
