import { expect, test } from "bun:test";
import type { ChatQuestion } from "@orcai/core/chat";
import { askCallerQuestion, questionAnswers, questionForm } from "../session-questions.js";

const question: ChatQuestion = {
  requestId: "q1",
  questions: [
    {
      id: "env",
      header: "Environment",
      question: "Which environment should I deploy?",
      options: [
        { label: "staging", description: "" },
        { label: "prod", description: "" },
      ],
    },
    {
      id: "checks",
      header: "Checks",
      question: "Which checks?",
      multiSelect: true,
      options: [
        { label: "lint", description: "" },
        { label: "tests", description: "" },
      ],
    },
    { id: "note", header: "Note", question: "Anything else?" },
  ],
};
const pending = { session_id: "s", run_id: "r", question };

test("questionForm maps chat questions to a form elicitation schema", () => {
  const form = questionForm(question);
  expect(form.requestedSchema).toEqual({
    type: "object",
    required: ["env", "checks", "note"],
    properties: {
      env: {
        title: "Environment",
        description: "Which environment should I deploy?",
        type: "string",
        enum: ["staging", "prod"],
      },
      checks: {
        title: "Checks",
        description: "Which checks?",
        type: "array",
        items: { type: "string", enum: ["lint", "tests"] },
      },
      note: { title: "Note", description: "Anything else?", type: "string" },
    },
  });
});

test("questionAnswers needs a non-empty answer for every question", () => {
  expect(
    questionAnswers(question, { env: "staging", checks: ["lint", "tests"], note: "go" }),
  ).toEqual({ env: ["staging"], checks: ["lint", "tests"], note: ["go"] });
  expect(questionAnswers(question, { env: "staging", checks: [], note: "go" })).toBeNull();
  expect(questionAnswers(question, { env: "staging", checks: ["lint"] })).toBeNull();
});

test("askCallerQuestion returns answers on accept and null on decline, error or secret", async () => {
  const accept = async () => ({
    action: "accept" as const,
    content: { env: "prod", checks: ["tests"], note: "ship" },
  });
  expect(await askCallerQuestion(pending, accept)).toEqual({
    env: ["prod"],
    checks: ["tests"],
    note: ["ship"],
  });
  expect(await askCallerQuestion(pending, async () => ({ action: "decline" as const }))).toBeNull();
  expect(
    await askCallerQuestion(pending, async () => {
      throw new Error("Client does not support elicitation");
    }),
  ).toBeNull();
  const secret = {
    ...pending,
    question: {
      ...question,
      questions: [{ id: "k", header: "Key", question: "API key?", isSecret: true }],
    },
  };
  let asked = false;
  expect(
    await askCallerQuestion(secret, async () => {
      asked = true;
      return { action: "accept" as const, content: { k: "x" } };
    }),
  ).toBeNull();
  expect(asked).toBe(false);
});
