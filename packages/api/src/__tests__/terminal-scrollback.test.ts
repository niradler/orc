import { describe, expect, test } from "bun:test";
import { Scrollback, safeStart, VtState } from "../terminals/scrollback.js";

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (chunks: Uint8Array[]) => chunks.map((c) => new TextDecoder().decode(c)).join("");

describe("Scrollback", () => {
  test("revisions are byte offsets and a retained revision replays only the missed bytes", () => {
    const log = new Scrollback(1024);
    log.append(enc("hello "));
    log.append(enc("world"));
    expect(log.end).toBe(11);
    expect(log.since(3)).toEqual({
      start: 3,
      reset: false,
      modes: "",
      chunks: [enc("lo "), enc("world")],
    });
    expect(log.since(11)).toEqual({ start: 11, reset: false, modes: "", chunks: [] });
    expect(dec(log.since(null).chunks)).toBe("hello world");
    expect(log.since(null)).toMatchObject({ start: 0, reset: true });
  });

  test("a revision that is no longer retained, or ahead of the log, resets", () => {
    const log = new Scrollback(10);
    for (const word of ["aaaaaa", "bbbbbb", "cccccc"]) log.append(enc(word));
    expect(log.since(2)).toEqual({ start: 12, reset: true, modes: "", chunks: [enc("cccccc")] });
    expect(log.since(99)).toMatchObject({ start: 12, reset: true });
    expect(log.since(14)).toEqual({ start: 14, reset: false, modes: "", chunks: [enc("cccc")] });
  });

  test("trimming never starts the replay inside an escape sequence", () => {
    const log = new Scrollback(12);
    log.append(enc("xxxxxxxxxx\x1b[3"));
    log.append(enc("1mred\x1b]0;ti"));
    log.append(enc("tle\x07ok"));
    const replay = log.since(null);
    expect(dec(replay.chunks)).toBe("ok");
    expect(replay.start).toBe(log.end - 2);
  });

  test("a trimmed head inside an escape sequence is cut at its end, keeping the rest", () => {
    const log = new Scrollback(8);
    log.append(enc("abcdefgh\x1b[1"));
    log.append(enc(";2Hvisible"));
    const replay = log.since(null);
    expect(dec(replay.chunks)).toBe("visible");
    expect(replay.start).toBe(log.end - 7);
  });

  test("a reset replay restores the input and screen modes set by trimmed output", () => {
    const log = new Scrollback(16);
    log.append(enc("\x1b[?1049h\x1b[?2004;1000;9999h\x1b[?25l"));
    log.append(enc("\x1b[?1000l\x1b[3"));
    log.append(enc("1m\x1b[?1006h"));
    log.append(enc("x".repeat(16)));
    const replay = log.since(null);
    expect(dec(replay.chunks)).toBe("x".repeat(16));
    expect(replay.modes).toBe("\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[?1000l\x1b[?1006h");
    expect(log.since(replay.start).modes).toBe("");
  });

  test("safeStart skips escape tails and UTF-8 continuation bytes", () => {
    expect(safeStart(enc("31mred"), VtState.Csi)).toBe(3);
    expect(safeStart(enc("title\x1b\\x"), VtState.Text)).toBe(7);
    expect(safeStart(enc("x\x07y"), VtState.Text)).toBe(2);
    expect(safeStart(enc("é").subarray(1), VtState.Ground)).toBe(1);
    expect(safeStart(enc("\x1bc"), VtState.Ground)).toBe(0);
  });
});
