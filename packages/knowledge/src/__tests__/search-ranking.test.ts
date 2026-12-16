import { describe, expect, test } from "bun:test";
import { documentScore } from "../search.js";

const rrf = (rank: number) => 1 / (60 + rank);
const ranks = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => rrf(from + i));

describe("documentScore", () => {
  test("semantic: a single rank-1 chunk beats a 30-chunk document ranked 2-31", () => {
    expect(documentScore([rrf(1)], "semantic")).toBeGreaterThan(
      documentScore(ranks(2, 31), "semantic"),
    );
  });

  test("keyword and hybrid: the multi-chunk bonus counts at most two supporting chunks", () => {
    for (const mode of ["lexical", "hybrid"] as const) {
      const long = documentScore(ranks(5, 60), mode);
      expect(long).toBeCloseTo(documentScore(ranks(5, 7), mode), 12);
      expect(long).toBeLessThanOrEqual(rrf(5) * 1.2);
      expect(documentScore(ranks(5, 7), mode)).toBeGreaterThan(documentScore([rrf(5)], mode));
    }
  });

  test("keyword: a single top chunk beats a long document that starts more than a dozen ranks lower", () => {
    expect(documentScore([rrf(1)], "lexical")).toBeGreaterThan(
      documentScore(ranks(14, 60), "lexical"),
    );
  });

  test("no chunks scores zero", () => {
    expect(documentScore([], "hybrid")).toBe(0);
  });
});
