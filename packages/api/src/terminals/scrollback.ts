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

interface Chunk {
  start: number;
  state: VtState;
  data: Uint8Array;
}

export interface Replay {
  start: number;
  reset: boolean;
  chunks: Uint8Array[];
}

export class Scrollback {
  private chunks: Chunk[] = [];
  private size = 0;
  private state = VtState.Ground;
  end = 0;

  constructor(private readonly limit: number) {}

  append(data: Uint8Array): void {
    this.chunks.push({ start: this.end, state: this.state, data });
    for (const byte of data) this.state = stepVt(this.state, byte);
    this.end += data.length;
    this.size += data.length;
    while (this.size > this.limit && this.chunks.length > 1) {
      this.size -= (this.chunks.shift() as Chunk).data.length;
    }
    this.alignHead();
  }

  since(revision: number | null): Replay {
    const head = this.chunks[0]?.start ?? this.end;
    if (revision === null || revision < head || revision > this.end) {
      return { start: head, reset: true, chunks: this.chunks.map((c) => c.data) };
    }
    const chunks: Uint8Array[] = [];
    for (const chunk of this.chunks) {
      const offset = revision - chunk.start;
      if (offset >= chunk.data.length) continue;
      chunks.push(offset > 0 ? chunk.data.subarray(offset) : chunk.data);
    }
    return { start: revision, reset: false, chunks };
  }

  private alignHead(): void {
    for (;;) {
      const head = this.chunks[0];
      if (!head || head.state === VtState.Ground) return;
      const skip = safeStart(head.data, head.state);
      if (skip < head.data.length || this.chunks.length === 1) {
        this.chunks[0] = {
          start: head.start + skip,
          state: VtState.Ground,
          data: head.data.subarray(skip),
        };
        this.size -= skip;
        return;
      }
      this.chunks.shift();
      this.size -= head.data.length;
    }
  }
}
