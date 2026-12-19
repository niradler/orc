import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { changes } from "@orcai/core/changes";
import { agentForSessionBackend } from "@orcai/core/coding-agents";
import { pathLabel } from "@orcai/core/display-path";
import { ConflictError, NotFoundError } from "@orcai/core/errors";
import { trackHostProcess } from "@orcai/core/exec-host";
import { ulid } from "@orcai/core/ids";
import { extractPreviewUrl } from "@orcai/core/workspace-environment";
import type { Launch, LaunchKind } from "./launch.js";
import { buildPtyEnv } from "./pty-env.js";
import { TerminalQueryResponder } from "./queries.js";
import { Scrollback } from "./scrollback.js";
import type { PtyHandle, SpawnPty } from "./spawn.js";

export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 32;
export const TICKET_TTL_SECONDS = 30;
const MAX_EXITED_KEPT = 16;
const COALESCE_MS = 5;
const MAX_FRAME_BYTES = 64 * 1024;
const RESTART_NOTICE = "ORC restarted; this terminal is no longer running.";

export type TerminalStatus = "running" | "exited";

export interface TerminalInfo {
  id: string;
  name: string;
  kind: LaunchKind;
  cwd: string | null;
  host: string | null;
  status: TerminalStatus;
  exit_code: number | null;
  pid: number | null;
  live_session_id: string | null;
  project_id: string | null;
  worktree_path: string | null;
  /** A dev-server terminal whose output is watched for the preview URL. */
  dev: boolean;
  preview_url: string | null;
  created_at: string;
}

export interface TerminalSink {
  replay(start: number, reset: boolean, modes: string): void;
  output(data: Uint8Array, end: number): void;
  replayed(): void;
  exit(code: number | null): void;
  close?(): void;
}

export interface TerminalMetadata {
  projectId?: string | null | undefined;
  worktreePath?: string | null | undefined;
  dev?: boolean | undefined;
}

export interface CreateTerminalInput {
  launch: Launch;
  name?: string | undefined;
  liveSessionId?: string | null | undefined;
  metadata?: TerminalMetadata | undefined;
  notice?: string | null | undefined;
  /** A local package-launch staging dir to remove once the terminal process exits. */
  staging?: string | null | undefined;
}

export interface TerminalManagerOptions {
  spawn: SpawnPty;
  env: Record<string, string | undefined>;
  max: number;
  scrollbackBytes: number;
  /** Reply to DA1/DA2 on the terminal's behalf. Off where the PTY layer (ConPTY) already does. */
  answerDeviceAttributes?: boolean | undefined;
  onPreviewUrl?: ((info: TerminalInfo, url: string) => void) | undefined;
  onTerminalClosed?: ((info: TerminalInfo) => void) | undefined;
  now?: (() => number) | undefined;
  statePath?: string | undefined;
}

interface Entry {
  info: TerminalInfo;
  pty: PtyHandle;
  responder: TerminalQueryResponder;
  sinks: Set<TerminalSink>;
  replyOwner: TerminalSink | null;
  scrollback: Scrollback;
  pending: Uint8Array[];
  pendingBytes: number;
  window: ReturnType<typeof setTimeout> | null;
  previewBuffer: string;
  decoder: TextDecoder;
  staging: string | null;
}

interface Ticket {
  terminalId: string;
  expiresAt: number;
}

function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
}

export class TerminalManager {
  private readonly entries = new Map<string, Entry>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly options: TerminalManagerOptions) {
    this.now = options.now ?? Date.now;
    this.restore();
  }

  list(): TerminalInfo[] {
    return [...this.entries.values()].map((e) => ({ ...e.info }));
  }

  get(id: string): TerminalInfo {
    return { ...this.entry(id).info };
  }

  rename(id: string, name: string): TerminalInfo {
    const entry = this.entry(id);
    entry.info.name = name;
    this.changed();
    return { ...entry.info };
  }

  findByLiveSession(liveSessionId: string): TerminalInfo | null {
    for (const e of this.entries.values()) {
      if (e.info.live_session_id === liveSessionId && e.info.status === "running") {
        return { ...e.info };
      }
    }
    return null;
  }

  linkLiveSession(
    input: {
      id: string;
      pid: number | null;
      backend: string;
      createdAt: Date;
      host: string | null;
    },
    validate?: (info: TerminalInfo) => void,
  ): TerminalInfo | null {
    if (input.pid == null) return null;
    for (const entry of this.entries.values()) {
      const info = entry.info;
      if (
        info.status === "running" &&
        info.pid === input.pid &&
        info.host === input.host &&
        info.kind === (agentForSessionBackend(input.backend)?.id ?? input.backend) &&
        Math.floor(Date.parse(info.created_at) / 1000) <=
          Math.floor(input.createdAt.getTime() / 1000)
      ) {
        validate?.({ ...info });
        if (info.live_session_id !== input.id) {
          info.live_session_id = input.id;
          this.changed();
        }
        return { ...info };
      }
    }
    return null;
  }

  // Callers that do side effects before create (making a worktree) check this first.
  assertCapacity(): void {
    const running = [...this.entries.values()].filter((e) => e.info.status === "running").length;
    if (running >= this.options.max) {
      throw new ConflictError(`Terminal limit reached (${this.options.max})`);
    }
  }

  create(input: CreateTerminalInput): TerminalInfo {
    this.assertCapacity();
    this.pruneExited();
    const id = ulid();
    const sinks = new Set<TerminalSink>();
    const entry: Entry = {
      info: {
        id,
        name: input.name?.trim() || defaultName(input),
        kind: input.launch.kind,
        cwd: input.launch.cwd ?? null,
        host: input.launch.host ?? null,
        status: "running",
        exit_code: null,
        pid: null,
        live_session_id: input.liveSessionId ?? null,
        project_id: input.metadata?.projectId ?? null,
        worktree_path: input.metadata?.worktreePath ?? null,
        dev: input.metadata?.dev ?? false,
        preview_url: null,
        created_at: new Date(this.now()).toISOString(),
      },
      pty: undefined as unknown as PtyHandle,
      responder: new TerminalQueryResponder({
        answerDeviceAttributes: this.options.answerDeviceAttributes ?? false,
      }),
      sinks,
      replyOwner: null,
      scrollback: new Scrollback(this.options.scrollbackBytes),
      pending: [],
      pendingBytes: 0,
      window: null,
      previewBuffer: "",
      decoder: new TextDecoder(),
      staging: input.staging ?? null,
    };
    if (input.notice) {
      entry.scrollback.append(new TextEncoder().encode(`\x1b[33m${input.notice}\x1b[0m\r\n`));
    }
    entry.pty = this.options.spawn(input.launch.spawnArgv ?? input.launch.argv, {
      cwd: input.launch.host ? undefined : input.launch.cwd,
      env: buildPtyEnv({ ...this.options.env, ...input.launch.env }),
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      onData: (data) => this.onData(entry, data),
    });
    entry.info.pid = entry.pty.pid;
    if (input.launch.host) trackHostProcess(input.launch.host, entry.pty.exited);
    this.entries.set(id, entry);
    this.changed();
    entry.pty.exited.then((code) => this.onExit(entry, code));
    return { ...entry.info };
  }

  attach(id: string, sink: TerminalSink, since: number | null = null): () => void {
    const entry = this.entry(id);
    this.flush(entry);
    const replay = entry.scrollback.since(since);
    sink.replay(replay.start, replay.reset, replay.modes);
    let end = replay.start;
    for (const chunk of replay.chunks) {
      end += chunk.length;
      sink.output(chunk, end);
    }
    sink.replayed();
    if (entry.info.status === "exited") sink.exit(entry.info.exit_code);
    entry.sinks.add(sink);
    return () => {
      entry.sinks.delete(sink);
      if (entry.replyOwner === sink) entry.replyOwner = null;
    };
  }

  reply(id: string, sink: TerminalSink, data: string): void {
    const entry = this.entries.get(id);
    if (!entry || (entry.replyOwner && entry.replyOwner !== sink)) return;
    entry.replyOwner = sink;
    this.write(id, data);
  }

  write(id: string, data: string | Uint8Array): void {
    const entry = this.entries.get(id);
    if (entry?.info.status === "running") entry.pty.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const entry = this.entries.get(id);
    if (entry?.info.status === "running") entry.pty.resize(cols, rows);
  }

  stop(id: string): TerminalInfo {
    const entry = this.entry(id);
    if (entry.info.status === "running") entry.pty.kill();
    return { ...entry.info };
  }

  remove(id: string): void {
    const entry = this.entry(id);
    if (entry.info.status === "running") entry.pty.kill();
    if (entry.info.preview_url) this.options.onTerminalClosed?.({ ...entry.info });
    this.closeSinks(entry);
    if (entry.window) clearTimeout(entry.window);
    this.entries.delete(id);
    this.changed();
    for (const [token, t] of this.tickets) if (t.terminalId === id) this.tickets.delete(token);
  }

  mintTicket(id: string): { ticket: string; expires_in: number } {
    this.entry(id);
    const now = this.now();
    for (const [token, t] of this.tickets) if (t.expiresAt <= now) this.tickets.delete(token);
    const ticket = randomToken();
    this.tickets.set(ticket, {
      terminalId: id,
      expiresAt: now + TICKET_TTL_SECONDS * 1000,
    });
    return { ticket, expires_in: TICKET_TTL_SECONDS };
  }

  redeemTicket(ticket: string, id: string): boolean {
    const t = this.tickets.get(ticket);
    if (!t) return false;
    this.tickets.delete(ticket);
    return t.terminalId === id && t.expiresAt > this.now() && this.entries.has(id);
  }

  shutdown(): void {
    this.closed = true;
    for (const entry of this.entries.values()) {
      if (entry.info.status === "running") entry.pty.kill();
      this.closeSinks(entry);
      if (entry.window) clearTimeout(entry.window);
    }
    this.entries.clear();
    changes.publish("terminals");
    this.tickets.clear();
  }

  private changed(): void {
    changes.publish("terminals");
    if (!this.options.statePath || this.closed) return;
    try {
      const temporary = `${this.options.statePath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(this.list()), { mode: 0o600 });
      renameSync(temporary, this.options.statePath);
    } catch {}
  }

  private restore(): void {
    if (!this.options.statePath) return;
    let saved: TerminalInfo[];
    try {
      saved = JSON.parse(readFileSync(this.options.statePath, "utf8"));
      if (!Array.isArray(saved)) return;
    } catch {
      return;
    }
    for (const info of saved) {
      if (typeof info?.id !== "string") continue;
      const entry: Entry = {
        info: {
          ...info,
          status: "exited",
          exit_code: info.status === "exited" ? info.exit_code : null,
          pid: null,
          preview_url: null,
        },
        pty: undefined as unknown as PtyHandle,
        responder: new TerminalQueryResponder({ answerDeviceAttributes: false }),
        sinks: new Set(),
        replyOwner: null,
        scrollback: new Scrollback(this.options.scrollbackBytes),
        pending: [],
        pendingBytes: 0,
        window: null,
        previewBuffer: "",
        decoder: new TextDecoder(),
        staging: null,
      };
      entry.scrollback.append(new TextEncoder().encode(`\x1b[33m${RESTART_NOTICE}\x1b[0m\r\n`));
      this.entries.set(info.id, entry);
    }
  }

  private entry(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new NotFoundError("Terminal", id);
    return entry;
  }

  private onData(entry: Entry, data: Uint8Array): void {
    const chunk = data.slice();
    if (entry.window === null) {
      this.publish(entry, chunk);
      entry.window = setTimeout(() => this.closeWindow(entry), COALESCE_MS);
    } else {
      entry.pending.push(chunk);
      entry.pendingBytes += chunk.length;
      if (entry.pendingBytes >= MAX_FRAME_BYTES) this.flush(entry);
    }
    if (entry.info.status === "running") {
      for (const reply of entry.responder.feed(chunk)) entry.pty.write(reply);
    }
    if (entry.info.dev && !entry.info.preview_url) {
      entry.previewBuffer = (
        entry.previewBuffer + entry.decoder.decode(chunk, { stream: true })
      ).slice(-8192);
      const url = extractPreviewUrl(entry.previewBuffer);
      if (url) {
        entry.info.preview_url = url;
        this.options.onPreviewUrl?.({ ...entry.info }, url);
        this.changed();
      }
    }
  }

  private closeWindow(entry: Entry): void {
    entry.window = null;
    if (entry.pendingBytes === 0) return;
    this.flush(entry);
    entry.window = setTimeout(() => this.closeWindow(entry), COALESCE_MS);
  }

  private flush(entry: Entry): void {
    if (entry.pendingBytes === 0) return;
    const data = entry.pending.length === 1 ? entry.pending[0] : Buffer.concat(entry.pending);
    entry.pending = [];
    entry.pendingBytes = 0;
    this.publish(entry, data as Uint8Array);
  }

  private publish(entry: Entry, data: Uint8Array): void {
    entry.scrollback.append(data);
    for (const sink of entry.sinks) sink.output(data, entry.scrollback.end);
  }

  private onExit(entry: Entry, code: number | null): void {
    if (entry.info.status === "exited") return;
    this.flush(entry);
    entry.info.status = "exited";
    entry.info.exit_code = code;
    if (entry.staging) {
      // The launch script is gone once its process exits; cleanup must not break
      // exit notification, and a just-exited child can briefly hold a handle.
      try {
        rmSync(entry.staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {}
      entry.staging = null;
    }
    if (entry.info.preview_url) {
      entry.info.preview_url = null;
      this.options.onTerminalClosed?.({ ...entry.info });
    }
    this.changed();
    for (const sink of entry.sinks) sink.exit(code);
  }

  private pruneExited(): void {
    const exited = [...this.entries.values()].filter((e) => e.info.status === "exited");
    for (const e of exited.slice(0, Math.max(0, exited.length - MAX_EXITED_KEPT))) {
      this.closeSinks(e);
      if (e.window) clearTimeout(e.window);
      this.entries.delete(e.info.id);
    }
  }

  private closeSinks(entry: Entry): void {
    const sinks = [...entry.sinks];
    entry.sinks.clear();
    entry.replyOwner = null;
    for (const sink of sinks) sink.close?.();
  }
}

function defaultName(input: CreateTerminalInput): string {
  const { launch } = input;
  const tail = pathLabel(launch.cwd);
  const label = launch.resume ? `${launch.kind} (resume)` : launch.kind;
  return tail ? `${label} · ${tail}` : label;
}
