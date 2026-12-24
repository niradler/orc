import {
  CHAT_UI_CONFIRMED_ACTIONS,
  type ChatUiActionName,
  type ChatUiActionReport,
  type ChatUiActionResult,
  chatUiActionSuccessText,
  chatUiCatalog,
} from "@orcai/core/chat-ui";
import type { UpdateTaskInput } from "@orcai/sdk/types";
import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "@/api/client";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useTriggerJob, useUpdateJob } from "@/hooks/useJobs";
import { useAddTaskComment, useDeleteTask, useUpdateTask } from "@/hooks/useTasks";
import { ChatToolSourceContext } from "@/lib/chat-tool-source";

type Params = Record<string, unknown>;
type Outcome = { tone: "success" | "error"; text: string };
type RunAction = (name: string, params: Params | undefined) => Promise<ChatUiActionResult | null>;

const REPORT_ATTEMPTS = 3;
const REPORT_RETRY_MS = 500;

/** The press id makes a retry safe: ORC records each press once. */
async function reportPress(threadId: string, report: ChatUiActionReport): Promise<boolean> {
  for (let attempt = 1; attempt <= REPORT_ATTEMPTS; attempt += 1) {
    try {
      await api.sessions.reportUiAction(threadId, report);
      return true;
    } catch {
      if (attempt < REPORT_ATTEMPTS)
        await new Promise((resolve) => setTimeout(resolve, REPORT_RETRY_MS * attempt));
    }
  }
  return false;
}

type ConfirmCopy = { title: string; description: string; label: string; destructive: boolean };
const CONFIRM_COPY: Partial<Record<ChatUiActionName, ConfirmCopy>> = {
  "task.delete": {
    title: "Delete this task?",
    description: "This permanently deletes the task. It cannot be undone.",
    label: "Delete",
    destructive: true,
  },
  "job.run": {
    title: "Run this job now?",
    description: "The job starts immediately with its saved command and settings.",
    label: "Run now",
    destructive: false,
  },
};

const ActionContext = createContext<{
  run: RunAction;
  /** Runs every action of one Button press, then tells the agent once. */
  press: (runActions: () => unknown) => Promise<void>;
  collect: (result: ChatUiActionResult | null) => void;
  pressing: boolean;
  pending: ReadonlySet<string>;
  outcome: Outcome | null;
} | null>(null);

/** Runs catalog actions as the signed-in user. Never throws: failures render inline. */
export function useChatUiAction() {
  const context = useContext(ActionContext);
  if (!context) throw new Error("useChatUiAction must be used inside ChatUiActionProvider");
  return context;
}

export function ChatUiActionFeedback() {
  const { outcome } = useChatUiAction();
  if (!outcome) return null;
  return (
    <p
      role={outcome.tone === "error" ? "alert" : "status"}
      data-testid="chat-ui-action-result"
      className={`mt-1.5 text-xs ${outcome.tone === "error" ? "text-error" : "text-on-surface-variant"}`}
    >
      {outcome.text}
    </p>
  );
}

export function ChatUiActionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const threadId = useContext(ChatToolSourceContext);
  const updateTask = useUpdateTask();
  const deleteTask = useDeleteTask();
  const addComment = useAddTaskComment();
  const triggerJob = useTriggerJob();
  const updateJob = useUpdateJob();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [confirming, setConfirming] = useState<{ name: ChatUiActionName; id: string } | null>(null);
  const [pressing, setPressing] = useState(false);
  const pressResults = useRef<ChatUiActionResult[] | null>(null);
  const resolveConfirm = useRef<((ok: boolean) => void) | null>(null);

  const confirm = useCallback(
    (name: ChatUiActionName, id: string) =>
      new Promise<boolean>((resolve) => {
        resolveConfirm.current?.(false);
        resolveConfirm.current = resolve;
        setConfirming({ name, id });
      }),
    [],
  );
  // Leaving the chat with the dialog open is a cancel; what already ran is still reported.
  useEffect(() => () => resolveConfirm.current?.(false), []);
  const settleConfirm = (ok: boolean) => {
    resolveConfirm.current?.(ok);
    resolveConfirm.current = null;
    setConfirming(null);
  };

  const execute = useCallback(
    async (name: ChatUiActionName, params: Params): Promise<void> => {
      const id = params.id as string;
      switch (name) {
        case "task.update": {
          const { id: _id, ...data } = params;
          await updateTask.mutateAsync({ id, ...(data as UpdateTaskInput) });
          return;
        }
        case "task.comment":
          await addComment.mutateAsync({ id, content: params.content as string });
          return;
        case "task.delete":
          await deleteTask.mutateAsync(id);
          await qc.invalidateQueries({ queryKey: ["task", id] });
          return;
        case "job.run":
          await triggerJob.mutateAsync(id);
          await qc.invalidateQueries({ queryKey: ["job", id] });
          return;
        case "job.setEnabled":
          await updateJob.mutateAsync({ id, enabled: params.enabled as boolean });
          return;
      }
    },
    [qc, updateTask, addComment, deleteTask, triggerJob, updateJob],
  );

  const run = useCallback<RunAction>(
    async (rawName, rawParams) => {
      const definition = chatUiCatalog.data.actions[rawName as ChatUiActionName];
      if (!definition) {
        setOutcome({ tone: "error", text: `Unknown action: ${rawName}` });
        return null;
      }
      const name = rawName as ChatUiActionName;
      // Dynamic params are resolved by json-render before this point; check the final values.
      const parsed = definition.params.safeParse(rawParams ?? {});
      if (!parsed.success) {
        setOutcome({ tone: "error", text: `Invalid ${name} parameters` });
        return null;
      }
      const params = parsed.data as Params;
      if (CHAT_UI_CONFIRMED_ACTIONS.has(name) && !(await confirm(name, params.id as string))) {
        return { action: name, params, outcome: "cancelled" };
      }
      const key = `${name}:${params.id as string}`;
      setPending((current) => new Set(current).add(key));
      setOutcome(null);
      try {
        await execute(name, params);
        setOutcome({ tone: "success", text: chatUiActionSuccessText(name, params) });
        return { action: name, params, outcome: "success" };
      } catch (cause) {
        const message = (cause instanceof Error ? cause.message : String(cause)).trim();
        const text = message || "The action failed";
        setOutcome({ tone: "error", text });
        return { action: name, params, outcome: "error", error: text.slice(0, 1000) };
      } finally {
        setPending((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }
    },
    [confirm, execute],
  );

  const collect = useCallback((result: ChatUiActionResult | null) => {
    if (result) pressResults.current?.push(result);
  }, []);
  const press = useCallback(
    async (runActions: () => unknown) => {
      if (pressResults.current) return;
      const results: ChatUiActionResult[] = [];
      pressResults.current = results;
      setPressing(true);
      try {
        await runActions();
      } finally {
        pressResults.current = null;
        setPressing(false);
      }
      if (!threadId || results.length === 0) return;
      if (await reportPress(threadId, { press_id: crypto.randomUUID(), results })) return;
      const done = results.some((result) => result.outcome !== "cancelled");
      setOutcome((shown) => ({
        tone: shown?.tone ?? "error",
        text: `${(done && shown?.text) || "Cancelled"}. The agent could not be told; send it a message.`,
      }));
    },
    [threadId],
  );

  const value = useMemo(
    () => ({ run, press, collect, pressing, pending, outcome }),
    [run, press, collect, pressing, pending, outcome],
  );
  const copy = confirming ? CONFIRM_COPY[confirming.name] : undefined;
  return (
    <ActionContext.Provider value={value}>
      {children}
      <ChatUiActionFeedback />
      <ConfirmDialog
        open={Boolean(confirming)}
        title={copy?.title ?? "Confirm action"}
        description={
          confirming && copy
            ? `${copy.description} Target ${confirming.name === "task.delete" ? "task" : "job"}: ${confirming.id}.`
            : "This runs as you through the ORC API."
        }
        confirmLabel={copy?.label ?? "Confirm"}
        variant={copy?.destructive === false ? "warning" : "destructive"}
        onConfirm={() => settleConfirm(true)}
        onCancel={() => settleConfirm(false)}
      />
    </ActionContext.Provider>
  );
}

/** json-render handlers keyed by catalog action name, delegating to the shared runner. */
export function useChatUiHandlers(): Record<string, (params: Params) => Promise<void>> {
  const { run, collect } = useChatUiAction();
  return useMemo(
    () =>
      Object.fromEntries(
        Object.keys(chatUiCatalog.data.actions).map((name) => [
          name,
          async (params: Params) => collect(await run(name, params)),
        ]),
      ),
    [run, collect],
  );
}
