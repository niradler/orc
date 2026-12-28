import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { getApiUrl } from "@/api/client";
import { FOLDER_FRESH_MS } from "@/hooks/useFolderPickerSession";
import { API_ACCESS_CHANGED } from "@/lib/api-credentials";
import { activeApiHeaders } from "@/lib/api-hosts";
import { watchStream } from "@/lib/reconnect";
import {
  consumeResourceEvents,
  getResourceConnection,
  invalidateResources,
  parseResources,
  refreshQueries,
  setResourceConnection,
} from "@/lib/resource-events";

type StreamMessage =
  | { type: "status"; status: ReturnType<typeof getResourceConnection> }
  | { type: "ready" }
  | { type: "change"; data: string }
  | { type: "unauthorized" }
  | { type: "hello" }
  | { type: "resume" };

function apply(client: QueryClient, message: StreamMessage): void {
  if (message.type === "status") setResourceConnection(message.status);
  else if (message.type === "ready") {
    setResourceConnection("connected");
    // Directory snapshots have no event stream. Replaying a just-started SSH scan
    // on the initial handshake doubles the work before the picker even opens.
    void refreshQueries(
      client,
      (key, query) =>
        key[0] !== "terminals" ||
        key[1] !== "browse" ||
        (query.state.fetchStatus !== "fetching" && query.isStaleByTime(FOLDER_FRESH_MS)),
    );
  } else if (message.type === "change") {
    const change = parseResources(message.data);
    void invalidateResources(client, change.resources, change.sessions);
  } else if (message.type === "unauthorized") window.dispatchEvent(new Event(API_ACCESS_CHANGED));
}

function stream(
  signal: AbortSignal,
  emit: (message: StreamMessage) => void,
  wake: EventTarget,
): Promise<void> {
  emit({ type: "status", status: "connecting" });
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let activeAttempt: AbortController | undefined;
  let reconnectImmediately = false;
  let attempt = 0;
  const connect = async (): Promise<void> => {
    if (activeAttempt || signal.aborted) return;
    if (!navigator.onLine) {
      emit({ type: "status", status: "disconnected" });
      return;
    }
    const attemptController = new AbortController();
    activeAttempt = attemptController;
    const abort = (): void => attemptController.abort();
    signal.addEventListener("abort", abort, { once: true });
    const watch = watchStream(attemptController);
    let lastActivity = Date.now();
    const keepAlive = (): void => {
      lastActivity = Date.now();
      watch();
    };
    const resume = (): void => {
      if (Date.now() - lastActivity >= 25_000) attemptController.abort();
    };
    wake.addEventListener("resume", resume, { signal: attemptController.signal });
    try {
      const response = await fetch(`${getApiUrl().replace(/\/+$/, "")}/events`, {
        headers: { Accept: "text/event-stream", ...activeApiHeaders() },
        credentials: "include",
        signal: attemptController.signal,
        cache: "no-store",
      });
      if (attemptController.signal.aborted) {
        await response.body?.cancel();
        attemptController.signal.throwIfAborted();
      }
      if (response.status === 401) {
        await response.body?.cancel();
        emit({ type: "unauthorized" });
        return;
      }
      await consumeResourceEvents(
        response,
        attemptController.signal,
        (event, data) => {
          if (attemptController.signal.aborted) return;
          if (event === "ready") {
            attempt = 0;
            emit({ type: "ready" });
          } else if (event === "change") emit({ type: "change", data });
        },
        keepAlive,
      );
    } catch (error) {
      if (!attemptController.signal.aborted) console.warn("ORC update stream disconnected", error);
    } finally {
      signal.removeEventListener("abort", abort);
      attemptController.abort();
      activeAttempt = undefined;
    }
    if (!signal.aborted) {
      emit({ type: "status", status: "disconnected" });
      if (navigator.onLine) {
        const delay = reconnectImmediately
          ? 0
          : Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5));
        reconnectImmediately = false;
        retryTimer = setTimeout(() => {
          void connect();
        }, delay);
      }
    }
  };
  const offline = (): void => {
    clearTimeout(retryTimer);
    emit({ type: "status", status: "disconnected" });
    activeAttempt?.abort();
  };
  const online = (): void => {
    clearTimeout(retryTimer);
    if (activeAttempt) {
      reconnectImmediately = true;
      activeAttempt.abort();
    } else void connect();
  };
  window.addEventListener("offline", offline);
  window.addEventListener("online", online);
  void connect();
  return new Promise((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(retryTimer);
        window.removeEventListener("offline", offline);
        window.removeEventListener("online", online);
        resolve();
      },
      { once: true },
    );
  });
}

export function ResourceEvents(): null {
  const client = useQueryClient();
  useEffect(() => {
    const controller = new AbortController();
    setResourceConnection("connecting");
    if (!navigator.locks || typeof BroadcastChannel !== "function") {
      void stream(controller.signal, (message) => apply(client, message), new EventTarget());
      return () => controller.abort();
    }
    const name = `orc-resource-events:${getApiUrl()}`;
    const channel = new BroadcastChannel(name);
    const wake = new EventTarget();
    let leader = false;
    channel.onmessage = ({ data }: MessageEvent<StreamMessage>) => {
      if (data.type === "resume") wake.dispatchEvent(new Event("resume"));
      else if (data.type !== "hello") apply(client, data);
      else if (leader) channel.postMessage({ type: "status", status: getResourceConnection() });
    };
    navigator.locks
      .request(name, { signal: controller.signal }, () => {
        if (controller.signal.aborted) return;
        leader = true;
        return stream(
          controller.signal,
          (message) => {
            apply(client, message);
            channel.postMessage(message);
          },
          wake,
        );
      })
      .catch(() => {});
    channel.postMessage({ type: "hello" });
    const resume = (): void => {
      if (!leader && document.visibilityState === "visible")
        channel.postMessage({ type: "resume" });
    };
    const restore = (event: PageTransitionEvent): void => {
      if (event.persisted && !leader) void refreshQueries(client);
    };
    const options = { signal: controller.signal };
    window.addEventListener("focus", resume, options);
    document.addEventListener("visibilitychange", resume, options);
    window.addEventListener("pageshow", restore, options);
    return () => {
      controller.abort();
      channel.close();
    };
  }, [client]);
  return null;
}
