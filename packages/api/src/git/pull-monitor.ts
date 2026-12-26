import { ForbiddenError } from "@orcai/core/errors";
import { githubPullReference } from "@orcai/core/github-sync";
import type { MonitorSource } from "@orcai/core/monitors";
import { redactRegisteredSecrets } from "@orcai/core/secret-redactor";
import type { Observation } from "@orcai/db/monitors";
import { z } from "zod";
import { type GithubDeps, githubAuth } from "./github.js";

type PullSource = Extract<MonitorSource, { kind: "github_pr" }>;

const query = `query OrcMonitor($owner:String!,$name:String!,$number:Int!) {
  repository(owner:$owner,name:$name) {
    pullRequest(number:$number) {
      state headRefOid mergeable reviewDecision
      reviews(last:1) { nodes { id state } }
      comments(last:1) { nodes { id } }
      reviewThreads(last:100) { nodes { id isResolved comments(last:1) { nodes { id } } } }
      commits(last:1) {
        nodes { commit { oid statusCheckRollup {
          state contexts(first:100) { totalCount nodes {
            ... on CheckRun { id name conclusion }
            ... on StatusContext { id context state }
          } }
        } } }
      }
    }
  }
}`;

const sha = z.string().regex(/^[a-f0-9]{40}$/i);
const comments = z.object({ nodes: z.array(z.object({ id: z.string() })) });
const pullResponse = z.object({
  errors: z.array(z.unknown()).length(0).optional(),
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        state: z.enum(["OPEN", "MERGED", "CLOSED"]),
        headRefOid: sha,
        mergeable: z.enum(["CONFLICTING", "MERGEABLE", "UNKNOWN"]),
        reviewDecision: z.string().nullable(),
        reviews: z.object({ nodes: z.array(z.object({ id: z.string(), state: z.string() })) }),
        comments,
        reviewThreads: z.object({
          nodes: z.array(z.object({ id: z.string(), isResolved: z.boolean(), comments })).max(100),
        }),
        commits: z.object({
          nodes: z
            .array(
              z.object({
                commit: z.object({
                  oid: sha,
                  statusCheckRollup: z
                    .object({
                      state: z.string(),
                      contexts: z.object({
                        totalCount: z.number().int().nonnegative().optional(),
                        nodes: z.array(
                          z.union([
                            z.object({
                              id: z.string(),
                              name: z.string(),
                              conclusion: z.string().nullable(),
                            }),
                            z.object({ id: z.string(), context: z.string(), state: z.string() }),
                          ]),
                        ),
                      }),
                    })
                    .nullable(),
                }),
              }),
            )
            .length(1),
        }),
      }),
    }),
  }),
});

const baselineSchema = z.object({
  head: sha,
  conflict: z.boolean(),
  failed: z.boolean(),
  failureIds: z.array(z.string()),
  holdIds: z.array(z.string()).optional(),
  review: z.string(),
  threads: z
    .array(z.object({ id: z.string(), resolved: z.boolean(), comment: z.string().nullable() }))
    .max(100)
    .optional(),
  decision: z.string().nullable(),
  pending: z.array(z.string()).optional(),
});

function reviewHash(...parts: unknown[]): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex");
}

type Pull = z.infer<typeof pullResponse>["data"]["repository"]["pullRequest"];
type Baseline = z.infer<typeof baselineSchema>;

function reviewChanges(
  data: Pull,
  previous: Baseline,
  review: string,
  threads: NonNullable<Baseline["threads"]>,
  token: string,
): string[] {
  // Older watches hashed ordered thread comments without IDs or resolution state.
  const comparable = previous.threads
    ? review
    : reviewHash(data.reviews, data.comments, {
        nodes: data.reviewThreads.nodes.map(({ comments }) => ({ comments })),
      });
  const decision = data.reviewDecision;
  let updated = previous.review !== comparable || decision !== previous.decision;
  const transitions = new Set<string>();
  if (previous.threads) {
    const prior = new Map(previous.threads.map((t) => [t.id, t]));
    for (const thread of threads) {
      const old = prior.get(thread.id);
      if (!old) {
        transitions.add("review thread now visible");
        continue;
      }
      if (thread.comment && thread.comment !== old.comment) updated = true;
      if (old.resolved !== thread.resolved)
        transitions.add(thread.resolved ? "review thread resolved" : "review thread reopened");
    }
  }
  const details = [...transitions];
  if (updated)
    details.unshift(
      decision ? `review updated (${bounded(decision, token)})` : "new review or comment",
    );
  return details;
}

function bounded(value: string, token: string) {
  return redactRegisteredSecrets(value, [token])
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .slice(0, 64);
}

export async function observePull(
  source: PullSource,
  baseline: string | null,
  deps: GithubDeps,
  signal: AbortSignal,
): Promise<Observation> {
  const pull = githubPullReference(source.url);
  if (!pull) throw new Error("Invalid pull request");
  const { token } = await githubAuth(deps);
  if (!token) throw new ForbiddenError("GitHub authentication required");
  const [owner, name] = pull.repo.split("/");
  signal.throwIfAborted();
  const response = await deps.fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { owner, name, number: pull.number } }),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if ([401, 403, 404].includes(response.status))
    throw new ForbiddenError("GitHub access unavailable");
  if (!response.ok) throw new Error("GitHub status unavailable");
  const payload = await response.json();
  if (
    source.wait_for &&
    z
      .object({ errors: z.array(z.object({ type: z.string().optional() })) })
      .safeParse(payload)
      .data?.errors.some((e) => e.type === "FORBIDDEN" || e.type === "NOT_FOUND")
  )
    throw new ForbiddenError("GitHub access unavailable");
  const data = pullResponse.parse(payload).data.repository.pullRequest;
  const commit = data.commits.nodes[0]?.commit;
  if (commit?.oid !== data.headRefOid) throw new Error("PR head is updating");
  const rollup = commit.statusCheckRollup;
  const contexts = rollup?.contexts.nodes ?? [];
  const holds = contexts.filter(
    (item) => "conclusion" in item && item.conclusion === "ACTION_REQUIRED",
  );
  const failing = contexts.filter((item) =>
    "conclusion" in item
      ? ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"].includes(item.conclusion ?? "")
      : ["ERROR", "FAILURE"].includes(item.state),
  );
  // A hold can account for a red rollup on its own.
  const failed =
    failing.length > 0 ||
    (!holds.length && (rollup?.state === "FAILURE" || rollup?.state === "ERROR"));
  const blocked = failed || holds.length > 0;
  const head = data.headRefOid;
  const names = (items: typeof contexts) =>
    items.map((c) => bounded("name" in c ? c.name : c.context, token)).join(", ");
  const checks: string[] = [];
  if (source.wait_for) {
    // Pending waits deduplicate by summary, so select the same names across reordered reads.
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    failing.sort(byId);
    holds.sort(byId);
  }
  const shownFailures = failing.slice(0, holds.length ? 2 : 3);
  if (failing.length) checks.push(`failed checks: ${names(shownFailures)}`);
  if (holds.length)
    checks.push(`action required: ${names(holds.slice(0, 3 - shownFailures.length))}`);
  if (source.wait_for) {
    const pinned = baseline ?? head;
    const prefix = `${pull.url} @ ${pinned} — `;
    const silent = (reason: string): Observation => ({
      terminal: true,
      baseline: pinned,
      initialStatus: prefix + reason,
    });
    if (pinned !== head) return { ...silent(`head changed to ${head}`), superseded: true };
    if (data.state !== "OPEN") return silent(data.state === "MERGED" ? "merged" : "closed");
    const total = rollup?.contexts.totalCount ?? contexts.length;
    const count = `${total} ${total === 1 ? "check" : "checks"}`;
    const complete =
      contexts.length > 0 &&
      contexts.length <= 100 &&
      rollup?.contexts.totalCount === contexts.length &&
      new Set(contexts.map((c) => c.id)).size === contexts.length &&
      contexts.every((c) => c.id.trim() && ("name" in c ? c.name : c.context).trim());
    const cancelled = contexts.filter(
      (c) => "conclusion" in c && (c.conclusion === "CANCELLED" || c.conclusion === "STALE"),
    );
    const results = contexts.map((c) => ("conclusion" in c ? c.conclusion : c.state));
    const passed = results.filter((r) => r === "SUCCESS").length;
    const skipped = contexts.filter((c) => "conclusion" in c && c.conclusion === "SKIPPED").length;
    const neutral = contexts.filter((c) => "conclusion" in c && c.conclusion === "NEUTRAL").length;
    const pending = results.filter((r) => r === null || r === "PENDING" || r === "EXPECTED").length;
    const counts = [
      passed && `${passed} passed`,
      failing.length && `${failing.length} failed`,
      holds.length && `${holds.length} action required`,
      pending && `${pending} pending`,
      cancelled.length && `${cancelled.length} cancelled`,
      skipped && `${skipped} skipped`,
      neutral && `${neutral} neutral`,
    ]
      .filter(Boolean)
      .join(", ");
    if (checks.length || (complete && failed && !cancelled.length)) {
      const summary = `${prefix}${count} (${counts}) — ${checks.join("; ") || "CI failed"}`;
      return {
        baseline: pinned,
        observedChecks: total,
        terminal: true,
        event: { attention: true, summary },
      };
    }
    if (cancelled.length) return silent(`checks cancelled: ${names(cancelled.slice(0, 3))}`);
    if (complete && rollup?.state === "SUCCESS" && passed + skipped + neutral === total)
      return {
        baseline: pinned,
        terminal: true,
        observedChecks: total,
        greenEvidence: reviewHash(contexts.toSorted((a, b) => a.id.localeCompare(b.id))),
        event: {
          attention: false,
          summary:
            prefix +
            (passed === total
              ? `${total}/${total} checks passed`
              : `${count} complete (${counts})`),
        },
      };
    return {
      terminal: false,
      baseline: pinned,
      observedChecks: Math.max(total, contexts.length),
      initialStatus: `${pull.url} @ ${pinned} — ${!contexts.length ? "no checks yet" : complete ? "checks pending" : "incomplete checks"}`,
    };
  }
  const events = source.events;
  const failureIds = failing.map((c) => c.id).sort();
  const holdIds = holds.map((c) => c.id).sort();
  const previous = baseline ? baselineSchema.parse(JSON.parse(baseline)) : null;
  const changed = previous?.head !== head;
  const conflict =
    data.mergeable === "CONFLICTING" ||
    (data.mergeable === "UNKNOWN" && !changed && previous?.conflict === true);
  const review = reviewHash(data.reviews, data.comments);
  const threads = data.reviewThreads.nodes.map(({ id, isResolved, comments }) => ({
    id,
    resolved: isResolved,
    comment: comments.nodes[0]?.id ?? null,
  }));
  const decision = data.reviewDecision;
  const terminal = data.state !== "OPEN";
  const details: string[] = [];
  const pending = new Set(previous?.pending ?? []);
  if (!blocked) pending.delete("checks");
  if (!conflict) pending.delete("conflict");
  if (decision !== "CHANGES_REQUESTED") pending.delete("review");
  let attention = false;
  if (!failing.length && failed) checks.push("CI failed");
  const ciSummary = checks.join("; ");
  if (terminal) {
    if (events.includes("closed")) details.push(data.state === "MERGED" ? "merged" : "closed");
  } else if (previous) {
    // Legacy failureIds included both classes. Seed known IDs once on the same head.
    const previousHolds = previous.holdIds ?? previous.failureIds;
    if (
      events.includes("checks_failed") &&
      blocked &&
      (changed ||
        (failed && !previous.failed) ||
        failureIds.some((id) => !previous.failureIds.includes(id)) ||
        holdIds.some((id) => !previousHolds.includes(id)))
    ) {
      details.push(ciSummary);
      pending.add("checks");
      attention = true;
    }
    if (events.includes("review")) {
      details.push(...reviewChanges(data, previous, review, threads, token));
      if (decision === "CHANGES_REQUESTED" && decision !== previous.decision) {
        pending.add("review");
        attention = true;
      }
    }
    if (events.includes("conflict") && conflict && (changed || !previous.conflict)) {
      details.push("merge conflict");
      pending.add("conflict");
      attention = true;
    }
  }
  return {
    terminal,
    initialStatus:
      !previous && blocked && events.includes("checks_failed")
        ? `At start @ ${head}: ${ciSummary}`
        : undefined,
    clearAttention: terminal || (Boolean(previous?.pending?.length) && pending.size === 0),
    baseline: JSON.stringify({
      head,
      conflict,
      failed,
      failureIds,
      holdIds,
      review,
      threads,
      decision,
      pending: [...pending],
    }),
    event: details.length
      ? { summary: `${pull.url} @ ${head} — ${details.join("; ")}`, attention }
      : undefined,
  };
}
