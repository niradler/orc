import {
  DISCUSSION_QUOTE_LIMIT,
  DISCUSSION_TURNS,
  type Discussion,
  type DiscussionPrompt,
  type DiscussionSummary,
  DiscussionSummarySchema,
} from "@orc/core/agent-discussions";
import type { AgentDefinition } from "@orc/core/agent-instances";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Send } from "lucide-react";
import { useState } from "react";
import { req } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useViewParam } from "@/lib/view-params";

const path = "/agent-discussions";
const selector =
  "block min-h-11 w-full min-w-0 rounded-md border border-outline-variant bg-background px-2 text-sm";
const statusText = {
  pending: "Waiting for an answer",
  mixed: "Reply withheld because another message joined the turn.",
  failed: "This turn did not complete.",
  unavailable: "The original reply is unavailable.",
  completed: "",
};

export function AgentDiscussion({ instances }: { instances: AgentDefinition[] }) {
  const cache = useQueryClient();
  const [rawId, setSelected] = useViewParam<string>("discussion", "");
  const selected = DiscussionSummarySchema.shape.id.safeParse(rawId).data ?? "";
  const [expanded, setExpanded] = useState(Boolean(selected));
  const [members, setMembers] = useState<string[]>([]);
  const [speaker, setSpeaker] = useState("");
  const [draft, setDraft] = useState("");
  const [quote, setQuote] = useState<number>();
  const [newId, setNewId] = useState(() => crypto.randomUUID());
  const recent = useQuery({
    queryKey: ["agent-discussions"],
    queryFn: () => req<DiscussionSummary[]>("GET", path),
  });
  const active = useQuery({
    queryKey: ["agent-discussion", selected],
    enabled: expanded && !!selected,
    queryFn: () => req<Discussion>("GET", `${path}/${selected}`),
    refetchInterval: (query) =>
      query.state.data?.turns[query.state.data.turns.length - 1]?.status === "pending"
        ? 1500
        : false,
  });
  const discussion = active.data;
  const participants = discussion?.members ?? members;
  const target = participants.includes(speaker) ? speaker : (participants[0] ?? "");
  const allowed = instances.find((i) => i.id === target)?.allowedPeers ?? [];
  const turns = discussion?.turns ?? [];
  const waiting = turns[turns.length - 1]?.status === "pending";
  const ready =
    participants.length >= 2 &&
    participants.every((member) => instances.some((i) => i.id === member));
  const send = useMutation({
    mutationFn: (input: DiscussionPrompt) =>
      req<Discussion>("PUT", `${path}/${selected || newId}`, input),
    onSuccess: (result) => {
      cache.setQueryData(["agent-discussion", result.id], result);
      void cache.invalidateQueries({ queryKey: ["agent-discussions"] });
      setSelected(result.id);
      setDraft("");
      setQuote(undefined);
      setNewId(crypto.randomUUID());
      setSpeaker(
        result.members[(result.members.indexOf(target) + 1) % result.members.length] ?? "",
      );
    },
    onError: () => {
      if (selected) void active.refetch();
    },
  });
  const error = send.error ?? recent.error ?? active.error;
  const quotes = turns.flatMap((turn, index) =>
    turn.reply && turn.reply.length <= DISCUSSION_QUOTE_LIMIT && allowed.includes(turn.speaker)
      ? [{ speaker: turn.speaker, index }]
      : [],
  );
  const locked =
    send.isPending || waiting || !ready || (!!selected && !discussion) || !!active.error;
  if (!expanded && instances.length < 2 && !recent.data?.length && !recent.error) return null;
  return (
    <div className="min-w-0 border-b border-outline-variant text-sm">
      <div className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          data-testid="discussion-toggle"
          aria-expanded={expanded}
          aria-controls="discussion-panel"
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronRight aria-hidden className={expanded ? "rotate-90" : ""} /> Discussions{" "}
          <span className="text-muted-foreground">{recent.data?.length ?? 0}</span>
        </Button>
        <HelpPopover label="Discussions" testId="discussion-help" side="top">
          Choose who answers. Only that agent receives your question. You can share a peer's answer
          up to {DISCUSSION_QUOTE_LIMIT} characters if the recipient allows that peer.
        </HelpPopover>
      </div>
      <div hidden={!expanded} id="discussion-panel" className="space-y-3 px-2 pb-3">
        <select
          data-testid="discussion-select"
          className={selector}
          aria-label="Discussion"
          value={selected}
          disabled={send.isPending || !!draft.trim()}
          onChange={(e) => {
            setSelected(e.target.value);
            setQuote(undefined);
            setSpeaker("");
            setMembers([]);
            send.reset();
          }}
        >
          <option value="">New discussion</option>
          {selected && !recent.data?.some((item) => item.id === selected) && (
            <option value={selected}>{discussion?.title ?? "Current discussion"}</option>
          )}
          {recent.data?.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
            </option>
          ))}
        </select>
        {!selected ? (
          <fieldset disabled={send.isPending}>
            <legend className="text-muted-foreground">Choose 2 to 4 participants</legend>
            <div className="flex flex-wrap gap-x-4">
              {instances.map(({ id }) => (
                <label key={id} className="flex min-h-11 min-w-0 items-center gap-2 break-all">
                  <input
                    type="checkbox"
                    data-testid="discussion-member"
                    value={id}
                    checked={members.includes(id)}
                    disabled={members.length >= 4 && !members.includes(id)}
                    onChange={(e) => {
                      setMembers(
                        e.target.checked
                          ? [...members, id]
                          : members.filter((member) => member !== id),
                      );
                      setSpeaker("");
                    }}
                  />
                  {id}
                </label>
              ))}
            </div>
          </fieldset>
        ) : (
          <p className="break-all text-muted-foreground">
            {participants.join(", ")} · {turns.length}/{DISCUSSION_TURNS}
          </p>
        )}
        <ol aria-live="polite" className="space-y-2">
          {turns.map((turn, index) => (
            <li
              key={index.toString()}
              data-testid="discussion-turn"
              className="border-l-2 border-outline-variant pl-3 [overflow-wrap:anywhere]"
            >
              <p className="whitespace-pre-wrap">
                <span className="text-muted-foreground">You · {index + 1} </span>
                {turn.prompt}
              </p>
              {turn.quote !== undefined && (
                <p className="text-xs text-muted-foreground">Included answer {turn.quote + 1}</p>
              )}
              <p className="whitespace-pre-wrap">
                <strong>{turn.speaker} </strong>
                {turn.reply ?? statusText[turn.status]}
              </p>
            </li>
          ))}
        </ol>
        {error && (
          <p role="alert" className="break-words text-error">
            {error.message}
          </p>
        )}
        {discussion && !ready && (
          <p role="alert">A participant is unavailable. Restore it to continue.</p>
        )}
        {turns.length >= DISCUSSION_TURNS ? (
          <p>Turn limit reached. Start a new discussion to continue.</p>
        ) : (
          ready && (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (locked || !draft.trim()) return;
                send.mutate({
                  members: participants,
                  speaker: target,
                  index: turns.length,
                  prompt: draft,
                  ...(quote !== undefined ? { quote } : {}),
                });
              }}
            >
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="min-w-0">
                  Ask
                  <select
                    data-testid="discussion-speaker"
                    className={selector}
                    disabled={send.isPending}
                    value={target}
                    onChange={(e) => {
                      setSpeaker(e.target.value);
                      setQuote(undefined);
                    }}
                  >
                    {participants.map((id) => (
                      <option key={id}>{id}</option>
                    ))}
                  </select>
                </label>
                {turns.length > 0 && (
                  <label className="min-w-0">
                    Share with this agent
                    <select
                      data-testid="discussion-quote"
                      className={selector}
                      value={quote ?? ""}
                      disabled={send.isPending}
                      onChange={(e) =>
                        setQuote(e.target.value === "" ? undefined : Number(e.target.value))
                      }
                    >
                      <option value="">No previous answer</option>
                      {quotes.map((item) => (
                        <option key={item.index} value={item.index}>
                          Answer {item.index + 1} · {item.speaker}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              <div className="flex items-end gap-2">
                <Textarea
                  data-testid="discussion-prompt"
                  disabled={send.isPending}
                  rows={2}
                  maxLength={1800}
                  aria-label="Discussion message"
                  placeholder="Ask a question"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <Button
                  type="submit"
                  className="min-h-11 sm:min-h-0"
                  data-testid="discussion-send"
                  aria-label="Send message"
                  disabled={
                    locked ||
                    !draft.trim() ||
                    (quote !== undefined && !quotes.some((item) => item.index === quote))
                  }
                >
                  <Send />
                  <span className="hidden sm:inline">Send</span>
                </Button>
              </div>
            </form>
          )
        )}
      </div>
    </div>
  );
}
