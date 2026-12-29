import type { FlowNode } from "../flow.js";

// Compiled into published installs. Overrides retain precedence; active runs
// retain their frozen definition. These templates share one execution contract.
const review: FlowNode = {
  kind: "agent",
  description: "Review the artifact and evidence, then reconcile reusable knowledge",
  skill: "orc-sdlc",
  backend: "$task.agent_backend",
  role: "reviewer",
  task_status: "review",
  outcomes: ["approved", "changes_requested", "insufficient_evidence"],
  on_error: "review_failed",
  prompt:
    "You are an independent reviewer. Read orc-sdlc references/review-and-delivery.md and review the actual artifact against acceptance criteria and connected callers. Do not implement the worker's fixes or approve your own implementation. Report approved only with sufficient evidence, changes_requested for concrete defects, or insufficient_evidence when required checks cannot be performed. Do not change task status directly.",
};

const developmentNodes: Record<string, FlowNode> = {
  build: {
    kind: "agent",
    description: "Understand, plan as needed, implement and verify the smallest complete change",
    skill: "$task.skill_name",
    backend: "$task.agent_backend",
    model: "$task.agent_model",
    role: "worker",
    task_status: "doing",
    reset_on_revisit: false,
    outcomes: ["submitted", "blocked"],
    on_error: "blocked",
    prompt:
      "Read the task, original acceptance criteria, relevant knowledge and affected callers. Use orc-sdlc to select the task kind and effort level; clarify or plan only as needed, then complete the assigned work. Verify observable behavior and completeness against the original criteria, self-review the final artifact, and record evidence, limits and the scoped knowledge review before reporting submitted. Report blocked when required input or validation is unavailable. Preserve this node's role and declared outcomes; do not start another flow or treat submission as permission to publish.",
  },
  review_gate: { kind: "gate", description: "Apply the task's agent-review preference" },
  review,
  rework: {
    kind: "gate",
    description: "Return to implementation while review rounds remain",
    loop: { while: { visits: { node: "build", lt: { var: "max_review_rounds" } } } },
  },
  done: { kind: "terminal", task_status: "done" },
  blocked_out: { kind: "terminal", task_status: "blocked" },
  escalated: {
    kind: "terminal",
    description: "Missing evidence, failed review or spent budget: human intervention needed",
    task_status: "paused",
  },
};

const deliveryEdges = [
  { from: "build", to: "review_gate", when: { outcome: "submitted" }, label: "submitted" },
  { from: "build", to: "blocked_out", when: { outcome: "blocked" }, label: "blocked" },
];
const feedbackEdges = [
  {
    from: "review",
    to: "rework",
    when: { outcome: "changes_requested" },
    label: "changes requested",
  },
  { from: "rework", to: "build", when: { outcome: "body" }, label: "budget left" },
  { from: "rework", to: "escalated", when: { outcome: "done" }, label: "spent budget" },
  {
    from: "review",
    to: "escalated",
    when: { always: true },
    label: "missing evidence / error",
  },
];
const developmentLimits = {
  // Allow the extra budget check on each return from review.
  max_node_executions: 21,
  max_parallel: 1,
};

/** Raw definitions are validated through parseFlowDefinition on load. */
export const BUILTIN_FLOW_SOURCES: Record<string, unknown> = {
  "orc-default": {
    name: "orc-default",
    version: 5,
    isolation: "worktree",
    description:
      "Development: understand, plan as needed, implement and verify, then independent review. Relevant memory and knowledge base guidance at start, rework and delivery.",
    entry: "build",
    limits: developmentLimits,
    nodes: developmentNodes,
    edges: [
      ...deliveryEdges,
      {
        from: "review_gate",
        to: "review",
        when: { var: "required_review", eq: true },
        label: "agent review required",
      },
      { from: "review_gate", to: "done", when: { always: true }, label: "agent review opted out" },
      { from: "review", to: "done", when: { outcome: "approved" }, label: "approved" },
      ...feedbackEdges,
    ],
  },
  "orc-human-review": {
    name: "orc-human-review",
    version: 5,
    isolation: "worktree",
    description:
      "Development with human sign-off: implement, verify and independently review, then wait for human approval. Feedback returns to implementation within the review budget.",
    entry: "build",
    limits: developmentLimits,
    nodes: {
      ...developmentNodes,
      review_gate: {
        kind: "gate",
        description: "Always require independent review before human sign-off",
      },
      signoff: {
        kind: "human",
        description: "Human approves delivery or requests changes",
        task_status: "review",
        outcomes: ["approved", "changes_requested"],
        prompt:
          "Review the artifact, verification evidence, risks and knowledge summary. Approve to complete, or request changes with feedback. Approval does not merge or deploy.",
      },
    },
    edges: [
      ...deliveryEdges,
      { from: "review_gate", to: "review", when: { always: true }, label: "independent review" },
      { from: "review", to: "signoff", when: { outcome: "approved" }, label: "ready for human" },
      ...feedbackEdges,
      { from: "signoff", to: "done", when: { outcome: "approved" }, label: "human approved" },
      {
        from: "signoff",
        to: "rework",
        when: { outcome: "changes_requested" },
        label: "human feedback",
      },
    ],
  },
  "orc-review-only": {
    name: "orc-review-only",
    version: 4,
    isolation: "worktree",
    description:
      "Review existing work: inspect the artifact, verify acceptance criteria and reconcile relevant knowledge. Approve, request changes or pause when evidence is missing.",
    entry: "review",
    limits: { max_node_executions: 4, execution_timeout_secs: 3_600, max_parallel: 1 },
    nodes: {
      review,
      done: developmentNodes.done,
      rejected: {
        kind: "terminal",
        description: "Return to implementation in a subsequent development run",
        task_status: "changes_requested",
      },
      escalated: developmentNodes.escalated,
    },
    edges: [
      { from: "review", to: "done", when: { outcome: "approved" }, label: "approved" },
      {
        from: "review",
        to: "rejected",
        when: { outcome: "changes_requested" },
        label: "changes requested",
      },
      {
        from: "review",
        to: "escalated",
        when: { always: true },
        label: "missing evidence / error",
      },
    ],
  },
};

export const BUILTIN_FLOW_NAMES = Object.keys(BUILTIN_FLOW_SOURCES);
export const DEFAULT_FLOW_NAME = "orc-default";
export const REVIEW_ONLY_FLOW_NAME = "orc-review-only";
