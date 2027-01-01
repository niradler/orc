import { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { CHAT_THREAD_PARAM } from "@/hooks/useChat";
import {
  patchSessionHome,
  readSessionHome,
  SESSION_ONLY_PARAM,
  type SessionHomeState,
} from "@/lib/session-home";

export type SessionHomeNav = ReturnType<typeof useSessionHome>;

export function useSessionHome() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const sessionOnly = params.get(SESSION_ONLY_PARAM);
  const entered = useRef<{ session: string; from: number } | null>(null);
  useEffect(() => {
    const state = window.history.state;
    if (state?.key && state.key !== location.key) return;
    const from = sessionOnlyFrom();
    if (!sessionOnly) entered.current = null;
    else if (from !== null) entered.current = { session: sessionOnly, from };
    else if (entered.current?.session === sessionOnly)
      window.history.replaceState(
        { ...state, usr: { ...state?.usr, sessionOnlyFrom: entered.current.from } },
        "",
      );
  }, [sessionOnly, location.key]);
  const go = useCallback(
    (
      patch: Partial<SessionHomeState>,
      options: { chatThread?: string | null; replace?: boolean } = {},
    ) => {
      const current = new URLSearchParams(window.location.search);
      const next = patchSessionHome(current, patch);
      if (options.chatThread) next.set(CHAT_THREAD_PARAM, options.chatThread);
      else if (options.chatThread === null) next.delete(CHAT_THREAD_PARAM);
      if (next.toString() === current.toString()) return;
      const session = next.get(SESSION_ONLY_PARAM);
      const entering = session && session !== current.get(SESSION_ONLY_PARAM);
      const from = entering ? historyIndex() : sessionOnlyFrom();
      navigate(
        { search: next.toString(), hash: window.location.hash },
        {
          replace: options.replace,
          ...(session && from !== null ? { state: { sessionOnlyFrom: from } } : {}),
        },
      );
    },
    [navigate],
  );
  const leaveSessionOnly = useCallback(() => {
    const from = sessionOnlyFrom();
    if (from !== null && from < historyIndex()) navigate(from - historyIndex());
    else go({ sessionOnly: null }, { replace: true });
  }, [go, navigate]);
  return { ...readSessionHome(params), go, leaveSessionOnly };
}

const ENTRY_KEY = "orcSessionHomeEntry";

function historyIndex(): number {
  return (window.history.state as { idx?: number } | null)?.idx ?? 0;
}

function sessionOnlyFrom(): number | null {
  const from: unknown = window.history.state?.usr?.sessionOnlyFrom;
  return typeof from === "number" ? from : null;
}

/** Remembers where full width began so Minimize can return to the page before it. */
export function useSessionHomeEntry(active: boolean) {
  const location = useLocation();
  const entry = useRef<number | null>(null);
  useEffect(() => {
    if (!active) {
      entry.current = null;
      return;
    }
    const state = window.history.state;
    if (state?.key && state.key !== location.key) return;
    const stored: unknown = state?.[ENTRY_KEY];
    if (
      typeof stored === "number" &&
      Number.isInteger(stored) &&
      stored >= 0 &&
      stored <= historyIndex()
    )
      entry.current = stored;
    entry.current ??= historyIndex();
    window.history.replaceState({ ...state, [ENTRY_KEY]: entry.current }, "");
  }, [active, location.key]);
}

export function sessionHomeExitSteps(): number {
  const current = historyIndex();
  const entry: unknown = window.history.state?.[ENTRY_KEY];
  return typeof entry === "number" && Number.isInteger(entry) && entry > 0 && entry <= current
    ? current - entry + 1
    : 0;
}
