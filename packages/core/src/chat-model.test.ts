import { describe, expect, test } from "bun:test";
import { ChatModelSchema } from "./chat.js";

describe("ChatModelSchema", () => {
  test("accepts ids with a bracketed variant suffix", () => {
    for (const id of ["opus[1m]", "claude-fable-5-1[1m]", "claude-opus-5-5[1m]"]) {
      expect(ChatModelSchema.safeParse(id).success).toBe(true);
    }
  });

  test("accepts the exact parameterized ids Cursor advertises over ACP", () => {
    for (const id of [
      "default[]",
      "grok-4.7[context=256k,reasoning_effort=high,fast=true]",
      "claude-opus-5[thinking=true,context=300k,effort=high,fast=false]",
      "gemini-3.1-pro[]",
    ]) {
      expect(ChatModelSchema.safeParse(id).success).toBe(true);
    }
  });

  test("rejects brackets anywhere but a single trailing suffix", () => {
    for (const id of ["[1m]", "opus[1m]x", "opus[1m][2]", "opus[$(x)]", "opus[a]b[c]"]) {
      expect(ChatModelSchema.safeParse(id).success).toBe(false);
    }
  });

  test("rejects a variant suffix that could carry a shell argument", () => {
    for (const id of ["opus[1m;rm -rf /]", "opus[a b]", "opus['x']", "opus[a|b]", "opus[a`b`]"]) {
      expect(ChatModelSchema.safeParse(id).success).toBe(false);
    }
  });
});
