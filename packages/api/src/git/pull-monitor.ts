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
      reviewThreads(last:100) { nodes { comments(last:1) { nodes { id } } } }
      commits(last:1) {
        nodes { commit { oid statusCheckRollup {
          state contexts(first:100) { nodes {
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
        reviewThreads: z.object({ nodes: z.array(z.object({ comments })) }),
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
  review: z.string(),
  decision: z.string().nullable(),
  pending: z.array(z.string()).optional(),
});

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
  if (!token) throw new Error("GitHub authentication required");
  const [owner, name] = pull.repo.split("/");
  const response = await deps.fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { owner, name, number: pull.number } }),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok) throw new Error("GitHub status unavailable");
  const data = pullResponse.parse(await response.json()).data.repository.pullRequest;
  const commit = data.commits.nodes[0]?.commit;
  if (commit?.oid !== data.headRefOid) throw new Error("PR head is updating");
  const rollup = commit.statusCheckRollup;
  const failing = (rollup?.contexts.nodes ?? []).filter((item) =>
    "conclusion" in item
      ? ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"].includes(
          item.conclusion ?? "",
        )
      : ["ERROR", "FAILURE"].includes(item.state),
  );
  const failed = failing.length > 0 || rollup?.state === "FAILURE" || rollup?.state === "ERROR";
  const failureIds = failing.map((c) => c.id).sort();
  const previous = baseline ? baselineSchema.parse(JSON.parse(baseline)) : null;
  const head = data.headRefOid;
  const changed = previous?.head !== head;
  const conflict =
    data.mergeable === "CONFLICTING" ||
    (data.mergeable === "UNKNOWN" && !changed && previous?.conflict === true);
  const review = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([data.reviews, data.comments, data.reviewThreads]))
    .digest("hex");
  const decision = data.reviewDecision;
  const terminal = data.state !== "OPEN";
  const details: string[] = [];
  const pending = new Set(previous?.pending ?? []);
  if (!failed) pending.delete("checks");
  if (!conflict) pending.delete("conflict");
  if (decision !== "CHANGES_REQUESTED") pending.delete("review");
  let attention = false;
  const names = failing.slice(0, 3).map((c) => bounded("name" in c ? c.name : c.context, token));
  const ciSummary = names.length ? `failed checks: ${names.join(", ")}` : "CI failed";
  if (terminal || previous) {
    if (terminal) {
      if (source.events.includes("closed"))
        details.push(data.state === "MERGED" ? "merged" : "closed");
    } else if (previous) {
      if (
        source.events.includes("checks_failed") &&
        failed &&
        (changed || !previous.failed || failureIds.some((id) => !previous.failureIds.includes(id)))
      ) {
        details.push(ciSummary);
        pending.add("checks");
        attention = true;
      }
      if (
        source.events.includes("review") &&
        (previous.review !== review || decision !== previous.decision)
      ) {
        if (decision === "CHANGES_REQUESTED" && decision !== previous.decision) {
          pending.add("review");
          attention = true;
        }
        details.push(decision ? `review updated (${decision})` : "new review or comment");
      }
      if (source.events.includes("conflict") && conflict && (changed || !previous.conflict)) {
        details.push("merge conflict");
        pending.add("conflict");
        attention = true;
      }
    }
  }
  return {
    terminal,
    initialStatus:
      !previous && failed && source.events.includes("checks_failed")
        ? `At start @ ${head}: ${ciSummary}`
        : undefined,
    clearAttention: terminal || (Boolean(previous?.pending?.length) && pending.size === 0),
    baseline: JSON.stringify({
      head,
      conflict,
      failed,
      failureIds,
      review,
      decision,
      pending: [...pending],
    }),
    event: details.length
      ? { summary: `${pull.url} @ ${head} — ${details.join("; ")}`, attention }
      : undefined,
  };
}
