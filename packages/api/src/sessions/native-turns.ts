type NativeObservation = {
  lastStatus: string;
  turnStart: number | null;
  lastNonRunningAt: number | null;
};

const observations = new Map<string, NativeObservation>();

/**
 * Track when a terminal session's current turn began, and return that time. It is null when this
 * process did not see the idle moment the turn started from, for example after a restart.
 */
export function observeNativeTurn(
  sessionId: string,
  transition: { previous: string | null; status: string },
): number | null {
  const observed = observations.get(sessionId);
  const now = Date.now();
  const { previous, status } = transition;
  let turnStart: number | null = null;
  if (previous === "running") turnStart = observed?.turnStart ?? null;
  else if (status === "running" && previous !== null && observed?.lastStatus === previous)
    turnStart = observed.lastNonRunningAt ?? now;
  if (status === "stopped") observations.delete(sessionId);
  else
    observations.set(sessionId, {
      lastStatus: status,
      turnStart: status === "running" ? turnStart : null,
      lastNonRunningAt: status === "running" ? (observed?.lastNonRunningAt ?? null) : now,
    });
  return turnStart;
}

export function nativeTurnStart(sessionId: string): number | null {
  return observations.get(sessionId)?.turnStart ?? null;
}
