export const MAX_RECONNECT_DELAY_MS = 15_000;

export function reconnectDelay(failures: number): number {
  return Math.min(1000 * 2 ** Math.max(0, failures - 1), MAX_RECONNECT_DELAY_MS);
}

/** Resolves after `ms`, on abort, or as soon as a wake source reports the connection may be back. */
export function waitToReconnect(
  ms: number,
  signal: AbortSignal,
  subscribe: (wake: () => void) => () => void,
): Promise<void> {
  return new Promise((resolve) => {
    let unsubscribe = () => {};
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    unsubscribe = subscribe(done);
    if (signal.aborted) done();
  });
}

// Browser timers can pause through sleep while a fetch still looks open.
// Compare wall time on resume, and leave recently active streams alone.
export function watchStream(controller: AbortController) {
  let lastActivity = Date.now();
  let timer: ReturnType<typeof setTimeout>;
  const abort = () => controller.abort();
  const activity = () => {
    if (controller.signal.aborted) return;
    lastActivity = Date.now();
    clearTimeout(timer);
    timer = setTimeout(abort, 65_000);
  };
  const resume = () => {
    if (document.visibilityState === "visible" && Date.now() - lastActivity >= 25_000) abort();
  };
  const restore = (event: PageTransitionEvent) => {
    if (event.persisted) abort();
  };
  const options = { signal: controller.signal };
  window.addEventListener("online", abort, options);
  window.addEventListener("offline", abort, options);
  window.addEventListener("focus", resume, options);
  window.addEventListener("pageshow", restore, options);
  document.addEventListener("visibilitychange", resume, options);
  controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  activity();
  return activity;
}
