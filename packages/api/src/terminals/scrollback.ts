export enum VtState {
  Ground,
  Escape,
  Csi,
  Text,
  TextEscape,
}

const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;

export function stepVt(state: VtState, byte: number): VtState {
  if (byte === CAN || byte === SUB) return VtState.Ground;
  switch (state) {
    case VtState.Ground:
      return byte === ESC ? VtState.Escape : VtState.Ground;
    case VtState.Escape:
      if (byte === ESC) return VtState.Escape;
      if (byte === 0x5b) return VtState.Csi;
      if (byte === 0x5d || byte === 0x50 || byte === 0x5f || byte === 0x5e || byte === 0x58)
        return VtState.Text;
      return byte >= 0x20 && byte <= 0x2f ? VtState.Escape : VtState.Ground;
    case VtState.Csi:
      if (byte === ESC) return VtState.Escape;
      return byte >= 0x40 && byte <= 0x7e ? VtState.Ground : VtState.Csi;
    case VtState.Text:
      if (byte === BEL) return VtState.Ground;
      return byte === ESC ? VtState.TextEscape : VtState.Text;
    case VtState.TextEscape:
      return byte === 0x5c ? VtState.Ground : stepVt(VtState.Escape, byte);
  }
}

export function safeStart(data: Uint8Array, state: VtState): number {
  let current = state;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i] as number;
    if (current === VtState.Ground && (byte < 0x80 || byte >= 0xc0)) return i;
    current = stepVt(current, byte);
  }
  return data.length;
}

const TRACKED_MODES = new Set([
  1, 6, 7, 25, 47, 1000, 1002, 1003, 1004, 1005, 1006, 1007, 1015, 1047, 1049, 2004,
]);

class ModeTracker {
  private state = VtState.Ground;
  private params = "";
  private readonly modes = new Map<number, boolean>();

  feed(data: Uint8Array): void {
    for (const byte of data) {
      const next = stepVt(this.state, byte);
      if (next === VtState.Csi && this.state !== VtState.Csi) this.params = "";
      else if (this.state === VtState.Csi && next === VtState.Csi && this.params.length < 64)
        this.params += String.fromCharCode(byte);
      else if (this.state === VtState.Csi && next === VtState.Ground) this.apply(byte);
      this.state = next;
    }
  }

  preamble(): string {
    let text = "";
    for (const [mode, on] of this.modes) text += `\x1b[?${mode}${on ? "h" : "l"}`;
    return text;
  }

  private apply(final: number): void {
    if ((final !== 0x68 && final !== 0x6c) || !this.params.startsWith("?")) return;
    for (const param of this.params.slice(1).split(";")) {
      const mode = Number(param);
      if (!TRACKED_MODES.has(mode)) continue;
      this.modes.delete(mode);
      this.modes.set(mode, final === 0x68);
    }
  }
}

interface Chunk {
  start: number;
  state: VtState;
  data: Uint8Array;
}

export interface Replay {
  start: number;
  reset: boolean;
  modes: string;
  chunks: Uint8Array[];
}

export class Scrollback {
  private chunks: Chunk[] = [];
  private size = 0;
  private state = VtState.Ground;
  private readonly trimmed = new ModeTracker();
  end = 0;

  constructor(private readonly limit: number) {}

  append(data: Uint8Array): void {
    this.chunks.push({ start: this.end, state: this.state, data });
    for (const byte of data) this.state = stepVt(this.state, byte);
    this.end += data.length;
    this.size += data.length;
    while (this.size > this.limit && this.chunks.length > 1) this.drop();
    this.alignHead();
  }

  since(revision: number | null): Replay {
    const head = this.chunks[0]?.start ?? this.end;
    if (revision === null || revision < head || revision > this.end) {
      return {
        start: head,
        reset: true,
        modes: this.trimmed.preamble(),
        chunks: this.chunks.map((c) => c.data),
      };
    }
    const chunks: Uint8Array[] = [];
    for (const chunk of this.chunks) {
      const offset = revision - chunk.start;
      if (offset >= chunk.data.length) continue;
      chunks.push(offset > 0 ? chunk.data.subarray(offset) : chunk.data);
    }
    return { start: revision, reset: false, modes: "", chunks };
  }

  private drop(): void {
    const head = this.chunks.shift() as Chunk;
    this.trimmed.feed(head.data);
    this.size -= head.data.length;
  }

  private alignHead(): void {
    for (;;) {
      const head = this.chunks[0];
      if (!head || head.state === VtState.Ground) return;
      const skip = safeStart(head.data, head.state);
      if (skip < head.data.length || this.chunks.length === 1) {
        this.trimmed.feed(head.data.subarray(0, skip));
        this.chunks[0] = {
          start: head.start + skip,
          state: VtState.Ground,
          data: head.data.subarray(skip),
        };
        this.size -= skip;
        return;
      }
      this.drop();
    }
  }
}
