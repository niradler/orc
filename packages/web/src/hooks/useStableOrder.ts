import { type FocusEvent, useCallback, useEffect, useRef, useState } from "react";
import { stableOrder, type Versioned } from "@/lib/stable-order";

/** Freezes row order while the list is hovered or keyboard-focused; states still update live. */
export function useStableOrder<T>({
  items,
  id,
  version,
  lookup,
  resetKey,
  loading = false,
  appendNew = false,
}: {
  items: readonly T[];
  id: (item: T) => string;
  version: (item: T) => string;
  lookup: (id: string) => T | undefined;
  resetKey: string;
  loading?: boolean;
  appendNew?: boolean;
}) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [snapshot, setSnapshot] = useState<{ key: string; rows: Versioned[] } | null>(null);
  const frozen = hover || focus;
  const live = items.map((item) => ({ id: id(item), version: version(item) }));
  const latest = useRef(live);
  latest.current = live;
  const filled = live.length > 0 && !loading;
  const rows =
    frozen && filled && snapshot?.key === resetKey && snapshot.rows.length ? snapshot.rows : null;
  useEffect(() => {
    if (!frozen) setSnapshot(null);
    else if (!rows && filled) setSnapshot({ key: resetKey, rows: latest.current });
  }, [frozen, rows, resetKey, filled]);
  const apply = useCallback(() => setSnapshot({ key: resetKey, rows: latest.current }), [resetKey]);
  const ref = useCallback((node: HTMLElement | null) => {
    if (node) return;
    setHover(false);
    setFocus(false);
  }, []);
  const props = { ref, ...listProps(setHover, setFocus) };
  if (!rows) return { items, pending: 0, apply, listProps: props };
  const kept = new Set<string>();
  const current = rows.flatMap((row) => {
    const item = lookup(row.id);
    const key = item === undefined ? undefined : id(item);
    if (key === undefined || kept.has(key)) return [];
    kept.add(key);
    return [{ id: key, version: row.version }];
  });
  const { order, pending } = stableOrder(current, live, (key) => lookup(key) !== undefined);
  // Group badges and overflow include arrivals without moving existing rows.
  if (appendNew) for (const row of live) if (!kept.has(row.id)) order.push(row.id);
  return {
    items: order.flatMap((key) => {
      const item = lookup(key);
      return item === undefined ? [] : [item];
    }),
    pending,
    apply,
    listProps: props,
  };
}

function listProps(setHover: (value: boolean) => void, setFocus: (value: boolean) => void) {
  return {
    onPointerEnter: () => setHover(true),
    onPointerLeave: () => setHover(false),
    onFocus: (event: FocusEvent<HTMLElement>) => {
      // The panel itself can be focused programmatically; only a row or control
      // reached with the keyboard counts as "the list has keyboard focus".
      if (event.target !== event.currentTarget && event.target.matches(":focus-visible"))
        setFocus(true);
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
    },
  };
}
