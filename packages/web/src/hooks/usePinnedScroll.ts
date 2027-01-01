import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const BOTTOM_SLACK = 4;
const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

function atBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_SLACK;
}

/**
 * Follows new output only while the reader is at the bottom; any upward gesture or
 * opening a disclosure releases it, and reaching the bottom again re-pins.
 */
export function usePinnedScroll({
  resetKey,
  count,
  restoring,
  expanded = false,
}: {
  resetKey: string;
  count: number;
  restoring: boolean;
  /** The viewport temporarily takes the whole screen. */
  expanded?: boolean;
}) {
  const viewport = useRef<HTMLElement | null>(null);
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [inner, setInner] = useState<HTMLElement | null>(null);
  const viewportRef = useCallback((node: HTMLElement | null) => {
    viewport.current = node;
    setElement(node);
  }, []);
  const [pinned, setPinnedState] = useState(true);
  const pinnedRef = useRef(true);
  const [releasedAt, setReleasedAt] = useState(count);
  const countRef = useRef(count);
  countRef.current = count;
  const lastTop = useRef(0);
  const lastHeight = useRef(0);
  const place = useRef<{ key: string; top: number; settled: number } | null>(null);
  const held = useRef<{ height: number; top: number; key: string } | null>(null);

  const setPinned = useCallback((value: boolean) => {
    if (pinnedRef.current === value) return;
    pinnedRef.current = value;
    setPinnedState(value);
    if (!value) setReleasedAt(countRef.current);
  }, []);

  const toBottom = useCallback(() => {
    const element = viewport.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    lastTop.current = element.scrollTop;
    lastHeight.current = element.clientHeight;
  }, []);

  const pinToBottom = useCallback(() => {
    place.current = null;
    setPinned(true);
    toBottom();
  }, [setPinned, toBottom]);

  const revealMessage = useCallback(
    (element: HTMLElement) => {
      // ResizeObserver can fire before the scroll event from a history jump.
      // Release the bottom lock synchronously or it can undo the jump.
      place.current = null;
      setPinned(false);
      element.scrollIntoView({ block: "center" });
    },
    [setPinned],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: resetKey marks a thread switch
  useLayoutEffect(() => {
    pinnedRef.current = true;
    setPinnedState(true);
    toBottom();
  }, [resetKey, toBottom]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    if (expanded) {
      if (!pinnedRef.current)
        place.current = { key: resetKey, top: lastTop.current, settled: element.scrollTop };
      return;
    }
    const before = place.current;
    place.current = null;
    if (before?.key !== resetKey || Math.abs(element.scrollTop - before.settled) > 1) return;
    element.scrollTop = before.top;
    lastTop.current = element.scrollTop;
  }, [expanded, resetKey]);

  useEffect(() => {
    if (!element) return;
    const onScroll = () => {
      const top = element.scrollTop;
      if (place.current) {
        // A taller viewport can clamp the offset; that is not the reader reaching the end.
        if (Math.abs(top - place.current.settled) <= 1) {
          lastTop.current = top;
          return;
        }
        place.current = null;
      }
      const grown = Math.max(0, element.clientHeight - lastHeight.current);
      lastHeight.current = element.clientHeight;
      if (atBottom(element)) setPinned(true);
      // A taller viewport clamps the offset by at most its growth; anything further is the reader.
      else if (grown && pinnedRef.current && top >= lastTop.current - grown - 1) return toBottom();
      else if (top < lastTop.current - 1) setPinned(false);
      lastTop.current = top;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) setPinned(false);
    };
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (UP_KEYS.has(event.key) && !target?.closest("input, textarea, [contenteditable]"))
        setPinned(false);
    };
    const onPointer = (event: PointerEvent) => {
      if (event.target === element) setPinned(false);
    };
    const onClick = (event: MouseEvent) => {
      if ((event.target as HTMLElement | null)?.closest("summary")) setPinned(false);
    };
    const follow = () => {
      if (pinnedRef.current) toBottom();
    };
    const observer = new ResizeObserver(follow);
    observer.observe(element);
    if (inner) observer.observe(inner);
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("wheel", onWheel, { passive: true });
    element.addEventListener("keydown", onKey);
    element.addEventListener("pointerdown", onPointer, { passive: true });
    element.addEventListener("click", onClick, { capture: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("keydown", onKey);
      element.removeEventListener("pointerdown", onPointer);
      element.removeEventListener("click", onClick, { capture: true });
    };
  }, [element, inner, setPinned, toBottom]);

  const keepPosition = useCallback(() => {
    const element = viewport.current;
    if (element)
      held.current = { height: element.scrollHeight, top: element.scrollTop, key: resetKey };
  }, [resetKey]);

  useLayoutEffect(() => {
    const anchor = held.current;
    const element = viewport.current;
    if (restoring || !anchor || !element) return;
    if (anchor.key === resetKey) {
      element.scrollTop = anchor.top + element.scrollHeight - anchor.height;
      lastTop.current = element.scrollTop;
      // Prepending local history changes the count without a network loading state.
      setReleasedAt(count);
    }
    held.current = null;
  }, [restoring, resetKey, count]);

  return {
    pinned,
    newCount: pinned ? 0 : Math.max(0, count - releasedAt),
    pinToBottom,
    revealMessage,
    keepPosition,
    element,
    viewportRef,
    contentRef: setInner,
  };
}
