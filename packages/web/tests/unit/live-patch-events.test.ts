import { afterEach, describe, expect, jest, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  flushResourceChanges,
  invalidateResources,
  type LivePatch,
  mergeLiveRows,
} from "../../src/lib/resource-events";

type Row = { id: string; last_activity_at: string | null; tokens?: number };

const row = (id: string, at: string | null, tokens = 0): Row => ({
  id,
  last_activity_at: at,
  tokens,
});

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

afterEach(() => {
  jest.useRealTimers();
});

describe("mergeLiveRows", () => {
  const current = {
    sessions: [row("a", "2026-12-17T10:03:00Z"), row("b", "2026-12-17T10:02:00Z"), row("c", null)],
  };

  test("replaces requested rows in place and keeps the others", () => {
    expect(mergeLiveRows(current, ["b"], [row("b", "2026-12-17T10:02:00Z", 9)], 10)).toEqual({
      sessions: [
        row("a", "2026-12-17T10:03:00Z"),
        row("b", "2026-12-17T10:02:00Z", 9),
        row("c", null),
      ],
    });
  });

  test("drops a requested row the server no longer lists", () => {
    expect(mergeLiveRows(current, ["a"], [], 10).sessions.map((r) => r.id)).toEqual(["b", "c"]);
  });

  test("ignores requested ids that are not rows of the list", () => {
    expect(mergeLiveRows(current, ["thread-1", "native-9"], [], 10)).toEqual(current);
  });

  test("adds newly qualifying rows, re-sorts by activity and caps at the limit", () => {
    const merged = mergeLiveRows(
      current,
      ["c", "d"],
      [row("c", "2026-12-17T10:05:00Z"), row("d", "2026-12-17T10:04:00Z")],
      3,
    );
    expect(merged.sessions.map((r) => r.id)).toEqual(["c", "d", "a"]);
  });

  test("keeps rows without activity last", () => {
    const merged = mergeLiveRows(
      { sessions: [row("x", null), row("y", "2026-12-17T09:00:00Z")] },
      [],
      [],
      10,
    );
    expect(merged.sessions.map((r) => r.id)).toEqual(["y", "x"]);
  });
});

function liveList(rows: () => Row[], patchRows: (ids: string[]) => Row[] | Promise<Row[]>) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
  const calls = { full: 0, patch: [] as string[][] };
  const livePatch: LivePatch = {
    limit: 5000,
    fetch: async (ids) => {
      calls.patch.push(ids);
      return { sessions: await patchRows(ids) };
    },
  };
  const observer = new QueryObserver(client, {
    queryKey: ["sessions", "live", false, undefined, false],
    queryFn: async () => {
      calls.full++;
      return { sessions: rows() };
    },
    meta: { livePatch },
  });
  const unsubscribe = observer.subscribe(() => {});
  return { client, calls, observer, unsubscribe };
}

async function publish(
  client: QueryClient,
  resources: Parameters<typeof invalidateResources>[1],
  sessions?: string[],
) {
  const refreshed = invalidateResources(client, resources, sessions);
  await flushResourceChanges(client);
  await refreshed;
}

describe("live list on the event stream", () => {
  test("an open but disabled list becomes stale without fetching a patch", async () => {
    const list = liveList(
      () => [row("a", "2026-12-17T10:00:00Z")],
      () => [],
    );
    try {
      await list.observer.refetch();
      list.observer.setOptions({ ...list.observer.options, enabled: false });
      await publish(list.client, ["session-activity"], ["a"]);
      expect(list.calls.patch).toEqual([]);
      expect(list.observer.getCurrentQuery().state.isInvalidated).toBe(true);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("a scoped activity event patches only the changed rows", async () => {
    let tokens = 1;
    const list = liveList(
      () => [row("a", "2026-12-17T10:00:00Z", tokens), row("b", "2026-12-17T09:00:00Z")],
      (ids) => ids.filter((id) => id === "a").map((id) => row(id, "2026-12-17T10:00:00Z", tokens)),
    );
    try {
      await list.observer.refetch();
      tokens = 7;
      const refreshed = invalidateResources(list.client, ["session-activity"], ["a", "thread-a"]);
      await refreshed;
      expect(list.calls.full).toBe(1);
      expect(list.calls.patch).toEqual([["a", "thread-a"]]);
      expect(list.observer.getCurrentResult().data?.sessions).toEqual([
        row("a", "2026-12-17T10:00:00Z", 7),
        row("b", "2026-12-17T09:00:00Z"),
      ]);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("events in one burst share a single patch request", async () => {
    const list = liveList(
      () => [row("a", "2026-12-17T10:00:00Z")],
      (ids) => ids.map((id) => row(id, "2026-12-17T10:00:00Z")),
    );
    try {
      await list.observer.refetch();
      const first = invalidateResources(list.client, ["session-activity"], ["a"]);
      const second = invalidateResources(list.client, ["session-activity"], ["a", "b"]);
      await Promise.all([first, second]);
      expect(list.calls.patch).toEqual([["a", "b"]]);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("more than 200 changed ids are fetched in pages of 200", async () => {
    const list = liveList(
      () => [],
      () => [],
    );
    try {
      await list.observer.refetch();
      const ids = Array.from({ length: 450 }, (_, i) => `s${i}`);
      await invalidateResources(list.client, ["session-activity"], ids);
      expect(list.calls.patch.map((page) => page.length)).toEqual([200, 200, 50]);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("a failed patch falls back to reloading the list", async () => {
    const list = liveList(
      () => [row("a", "2026-12-17T10:00:00Z")],
      () => {
        throw new Error("offline");
      },
    );
    try {
      await list.observer.refetch();
      await invalidateResources(list.client, ["session-activity"], ["a"]);
      expect(list.calls.full).toBe(2);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("a list that never loaded is not patched", async () => {
    const list = liveList(
      () => [],
      () => [],
    );
    try {
      list.client.removeQueries();
      await invalidateResources(list.client, ["session-activity"], ["a"]);
      expect(list.calls.patch).toEqual([]);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("a patch that resolves after a newer full read is dropped", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let tokens = 1;
    const list = liveList(
      () => [row("a", "2026-12-17T10:00:00Z", tokens)],
      async () => {
        await gate;
        return [row("a", "2026-12-17T10:00:00Z", 2)];
      },
    );
    try {
      await list.observer.refetch();
      const patched = invalidateResources(list.client, ["session-activity"], ["a"]);
      void flushResourceChanges(list.client);
      await new Promise((done) => setTimeout(done, 0));
      expect(list.calls.patch).toEqual([["a"]]);
      tokens = 3;
      await list.observer.refetch();
      release();
      await patched;
      expect(list.observer.getCurrentResult().data?.sessions).toEqual([
        row("a", "2026-12-17T10:00:00Z", 3),
      ]);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("unscoped activity waits for one reload per 15s window", async () => {
    jest.useFakeTimers();
    const list = liveList(
      () => [row("a", "2026-12-17T10:00:00Z")],
      () => [],
    );
    try {
      await list.observer.refetch();
      for (let i = 0; i < 5; i++) {
        const refreshed = invalidateResources(list.client, ["session-activity"]);
        jest.advanceTimersByTime(400);
        await refreshed;
      }
      expect(list.calls.full).toBe(1);
      jest.advanceTimersByTime(15_000);
      await settle();
      expect(list.calls.full).toBe(2);
      jest.advanceTimersByTime(30_000);
      await settle();
      expect(list.calls.full).toBe(2);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("a structural sessions event still reloads the list at once", async () => {
    const list = liveList(
      () => [row("a", "2026-12-17T10:00:00Z")],
      () => [],
    );
    try {
      await list.observer.refetch();
      await invalidateResources(list.client, ["sessions"]);
      expect(list.calls.full).toBe(2);
      await invalidateResources(list.client, ["sessions", "session-activity"]);
      expect(list.calls.full).toBe(3);
      // A structural refresh in the same window already includes the changed rows.
      const structural = invalidateResources(list.client, ["sessions"]);
      await publish(list.client, ["session-activity"], ["a"]);
      await structural;
      expect(list.calls.full).toBe(4);
      expect(list.calls.patch).toEqual([]);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("lists without a live patch keep their immediate activity refresh", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
    });
    let reads = 0;
    const observer = new QueryObserver(client, {
      queryKey: ["sessions", "live", false],
      queryFn: async () => ++reads,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await observer.refetch();
      await invalidateResources(client, ["session-activity"]);
      expect(reads).toBe(2);
    } finally {
      unsubscribe();
      client.clear();
    }
  });
});

describe("usage report on the event stream", () => {
  test("usage events reload the report once per window, other usage views at once", async () => {
    jest.useFakeTimers();
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
    });
    const reads = { report: 0, cache: 0 };
    const report = new QueryObserver(client, {
      queryKey: ["usage-report", "30", "day", "", "", "all"],
      queryFn: async () => ++reads.report,
    });
    const cache = new QueryObserver(client, {
      queryKey: ["session-cache", "s1"],
      queryFn: async () => ++reads.cache,
    });
    const cleanup = [report.subscribe(() => {}), cache.subscribe(() => {})];
    try {
      await Promise.all([report.refetch(), cache.refetch()]);
      for (let i = 0; i < 4; i++) {
        const refreshed = invalidateResources(client, ["usage"], ["s1"]);
        jest.advanceTimersByTime(400);
        await refreshed;
      }
      expect(reads.report).toBe(1);
      expect(reads.cache).toBe(5);
      await publish(client, []);
      expect(reads.report).toBe(2);
      expect(report.getCurrentResult().data).toBe(2);
    } finally {
      for (const unsubscribe of cleanup) unsubscribe();
      client.clear();
    }
  });

  test("a reload is not scheduled when nothing changed", async () => {
    jest.useFakeTimers();
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
    });
    let reads = 0;
    const report = new QueryObserver(client, {
      queryKey: ["usage-report", "30"],
      queryFn: async () => ++reads,
    });
    const unsubscribe = report.subscribe(() => {});
    try {
      await report.refetch();
      await publish(client, ["sessions"]);
      jest.advanceTimersByTime(60_000);
      await settle();
      expect(reads).toBe(1);
    } finally {
      unsubscribe();
      client.clear();
    }
  });
});

describe("live patch review cases", () => {
  test("overlapping patches both land when each request outlasts the burst window", async () => {
    const gates: (() => void)[] = [];
    const list = liveList(
      () => [row("a", "2026-12-17T10:00:00Z", 1), row("b", "2026-12-17T09:00:00Z", 1)],
      async (ids) => {
        await new Promise<void>((done) => gates.push(done));
        return ids.map((id) =>
          row(id, id === "a" ? "2026-12-17T10:00:00Z" : "2026-12-17T09:00:00Z", 5),
        );
      },
    );
    try {
      await list.observer.refetch();
      const first = invalidateResources(list.client, ["session-activity"], ["a"]);
      void flushResourceChanges(list.client);
      await new Promise((done) => setTimeout(done, 0));
      const second = invalidateResources(list.client, ["session-activity"], ["b"]);
      void flushResourceChanges(list.client);
      await new Promise((done) => setTimeout(done, 0));
      expect(gates.length).toBe(2);
      gates[0]?.();
      await first;
      gates[1]?.();
      await second;
      expect(list.calls.full).toBe(1);
      expect(list.observer.getCurrentResult().data?.sessions).toEqual([
        row("a", "2026-12-17T10:00:00Z", 5),
        row("b", "2026-12-17T09:00:00Z", 5),
      ]);
    } finally {
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("a chat message event in the same burst keeps the list on the 15s window", async () => {
    jest.useFakeTimers();
    const list = liveList(
      () => [row("a", "2026-12-17T10:00:00Z")],
      () => [],
    );
    let messageReads = 0;
    const messages = new QueryObserver(list.client, {
      queryKey: ["sessions", "messages", "s1"],
      queryFn: async () => ++messageReads,
    });
    const stop = messages.subscribe(() => {});
    try {
      await Promise.all([list.observer.refetch(), messages.refetch()]);
      const refreshed = invalidateResources(list.client, ["session-activity", "session-messages"]);
      jest.advanceTimersByTime(400);
      await refreshed;
      expect(list.calls.full).toBe(1);
      expect(messageReads).toBe(2);
      jest.advanceTimersByTime(15_000);
      await settle();
      expect(list.calls.full).toBe(2);
    } finally {
      stop();
      list.unsubscribe();
      list.client.clear();
    }
  });

  test("an active-only list is not reloaded by unscoped activity", async () => {
    jest.useFakeTimers();
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
    });
    let reads = 0;
    const livePatch: LivePatch = { limit: 5000, fetch: async () => ({ sessions: [] }) };
    const observer = new QueryObserver(client, {
      queryKey: ["sessions", "live", true, undefined, false],
      queryFn: async () => {
        reads++;
        return { sessions: [] };
      },
      meta: { livePatch },
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await observer.refetch();
      const refreshed = invalidateResources(client, ["session-activity"]);
      jest.advanceTimersByTime(400);
      await refreshed;
      jest.advanceTimersByTime(30_000);
      await settle();
      expect(reads).toBe(1);
    } finally {
      unsubscribe();
      client.clear();
    }
  });
});

test("a list no one is viewing is marked stale instead of patched, and reloads when shown again", async () => {
  const list = liveList(
    () => [row("a", "2026-12-17T10:00:00Z", 1)],
    () => [],
  );
  try {
    await list.observer.refetch();
    list.unsubscribe();
    await invalidateResources(list.client, ["session-activity"], ["a"]);
    expect(list.calls.patch).toEqual([]);
    expect(list.calls.full).toBe(1);
    const again = list.observer.subscribe(() => {});
    await new Promise((done) => setTimeout(done, 0));
    await list.client
      .getQueryCache()
      .find({ queryKey: ["sessions", "live", false, undefined, false] })?.promise;
    expect(list.calls.full).toBe(2);
    again();
  } finally {
    list.client.clear();
  }
});
