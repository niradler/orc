import { expect, test } from "bun:test";
import { flowTemplates } from "@orcai/core/flow-templates";
import { flowFile, readFlowFile } from "../../src/lib/flow-file";

test("portable copies preserve each graph and never include project state", () => {
  for (const { definition } of flowTemplates) {
    const raw = flowFile(definition);
    expect(readFlowFile(raw)).toEqual(definition);
    expect(() =>
      readFlowFile(JSON.stringify({ ...JSON.parse(raw), project_id: "elsewhere" })),
    ).toThrow();
  }
});
test("reject incompatible versions, dangerous actions, bound references and sensitive text", () => {
  const definition = flowTemplates[0].definition;
  for (const node of [
    { kind: "command", command: "echo demo" },
    { kind: "job", job_id: "local" },
    { kind: "agent", agent: "private" },
    { kind: "agent", agent: "$assistant", prompt: "password=example" },
  ]) {
    const copy = JSON.parse(flowFile(definition));
    Object.assign(copy.definition.nodes.intake, node);
    expect(() => readFlowFile(JSON.stringify(copy))).toThrow();
  }
  expect(() => readFlowFile(flowFile(definition).replace("orc-flow-v1", "orc-flow-v2"))).toThrow();
  expect(() => readFlowFile("x".repeat(500000))).toThrow();
});
