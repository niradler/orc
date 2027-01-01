import { z } from "zod";
import { ValidationError } from "./errors.js";

export const PeerAccessSchema = z.enum(["off", "chosen", "everything"]);
export type PeerAccess = z.infer<typeof PeerAccessSchema>;

export const PeerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\p{C}]+$/u, "Use a name without control characters");
const ProjectIdsSchema = z.array(z.string().min(1).max(64)).max(500);

export const PeerSchema = z.object({
  id: z.uuid(),
  name: PeerNameSchema,
  url: z.string().nullable(),
  ssh: z.object({ host: z.string(), port: z.number().int().min(1).max(65535) }).nullable(),
  access: PeerAccessSchema,
  projects: ProjectIdsSchema,
  connected_at: z.number().int(),
  last_used: z.number().int().nullable(),
});
export type Peer = z.infer<typeof PeerSchema>;

export const PeerProjectSchema = z.object({ id: z.string(), name: z.string().max(200) });

/** What the other ORC says this one may do there. */
export const PeerSelfSchema = z.object({
  id: z.uuid(),
  name: PeerNameSchema,
  access: PeerAccessSchema,
  projects: z.array(PeerProjectSchema).max(500),
});
export type PeerSelf = z.infer<typeof PeerSelfSchema>;

export const PeerStatusSchema = z.object({
  online: z.boolean(),
  reachable: z.boolean(),
  access: PeerAccessSchema.nullable(),
  projects: z.array(PeerProjectSchema),
  error: z.string().nullable(),
});
export type PeerStatus = z.infer<typeof PeerStatusSchema>;

export const PeerListSchema = z.object({
  self: z.object({ id: z.uuid(), name: PeerNameSchema }),
  peers: z.array(PeerSchema),
  projects: z.array(PeerProjectSchema),
});
export type PeerList = z.infer<typeof PeerListSchema>;

const codeField = z
  .string()
  .max(20)
  .transform((value) => value.replace(/[\s-]/g, ""))
  .pipe(z.string().regex(/^\d{8}$/, "Enter the 8-digit code"));

export const PeerConnectSchema = z
  .object({
    code: codeField,
    url: z.string().max(2048).optional(),
    ssh: z.string().max(255).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    my_url: z.string().max(2048).optional(),
  })
  .strict()
  .refine(
    (value) => Boolean(value.url) !== Boolean(value.ssh),
    "Enter a web address or an SSH host",
  );
export type PeerConnect = z.input<typeof PeerConnectSchema>;

export const PeerUpdateSchema = z
  .object({
    name: PeerNameSchema.optional(),
    access: PeerAccessSchema.optional(),
    projects: ProjectIdsSchema.optional(),
    url: z.string().max(2048).nullable().optional(),
  })
  .strict();
export type PeerUpdate = z.infer<typeof PeerUpdateSchema>;

export const PeerCodeSchema = z.object({ code: z.string(), expires: z.number().int() });
export type PeerCode = z.infer<typeof PeerCodeSchema>;
export const PeerTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  status: z.string(),
  priority: z.string(),
  project_id: z.string(),
  updated_at: z.number(),
});
export const PeerActivitySchema = z.object({
  id: z.string(),
  at: z.number(),
  action: z.string(),
  note: z.string().nullable(),
});
export type PeerActivity = z.infer<typeof PeerActivitySchema>;

export const PeerPairSchema = z
  .object({
    code: z.string().regex(/^\d{8}$/),
    id: z.uuid(),
    name: PeerNameSchema,
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    url: z.string().max(2048).nullable(),
  })
  .strict();
export const PeerPairedSchema = z.object({
  id: z.uuid(),
  name: PeerNameSchema,
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

function privateHost(host: string): boolean {
  if (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(host)) return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)[\d.]+$/.test(host)) return true;
  if (/^\[f[cd][0-9a-f]{2}:/.test(host)) return true;
  return /^[a-z0-9-]*[a-z][a-z0-9-]*$/.test(host) || /\.(local|lan|home\.arpa)$/.test(host);
}

/** The origin to call. Plain HTTP would show secrets to the internet, so it stays at home. */
export function peerAddress(input: string): string {
  const text = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new ValidationError("Enter a web address such as https://orc.example.com");
  }
  if (url.username || url.password || url.search || url.hash || !/^\/?$/.test(url.pathname))
    throw new ValidationError("Enter only the address, without a path or sign-in details.");
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && privateHost(url.hostname)) return url.origin;
  throw new ValidationError("Use https for an ORC outside your home network.");
}

/** The address this ORC offers for calls back; one the other side would refuse is left out. */
export function returnAddress(input: string | null | undefined): string | null {
  try {
    return input ? peerAddress(input) : null;
  } catch {
    return null;
  }
}

export const MoveKindSchema = z.enum(["task", "project", "skill", "rule", "memory", "document"]);
export type MoveKind = z.infer<typeof MoveKindSchema>;
const MoveModeSchema = z.enum(["copy", "move"]);

/** `scope` is the project of a memory, or the folder of a rule. */
export const SendItemSchema = z
  .object({
    kind: MoveKindSchema,
    ref: z.string().min(1).max(300),
    scope: z.string().min(1).max(4096).optional(),
    mode: MoveModeSchema.default("copy"),
  })
  .strict();
export type SendItem = z.input<typeof SendItemSchema>;

export const MAX_PARCEL_CHARS = 16_000_000;
export const OfferSchema = z
  .object({
    id: z.uuid(),
    kind: MoveKindSchema,
    mode: MoveModeSchema,
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    body: z.string().max(MAX_PARCEL_CHARS),
  })
  .strict();
export const OfferStateSchema = z.object({
  state: z.enum(["waiting", "saved", "declined"]),
  receipt: z.string().nullable(),
  note: z.string().nullable(),
});

export const MoveSchema = z.object({
  id: z.uuid(),
  direction: z.enum(["in", "out"]),
  peer: z.object({ id: z.string(), name: z.string() }),
  kind: z.enum([...MoveKindSchema.options, "memories"]),
  title: z.string(),
  mode: MoveModeSchema,
  state: z.enum(["queued", "waiting", "saved", "done", "kept", "declined", "failed"]),
  note: z.string().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});
export type Move = z.infer<typeof MoveSchema>;
/** What a waiting item holds, for reading before it is accepted. */
export const MovePreviewSchema = z.object({
  facts: z.array(z.string()),
  text: z.string(),
  truncated: z.boolean(),
  project: z.string().nullable(),
});
export type MovePreview = z.infer<typeof MovePreviewSchema>;
export const MoveAcceptSchema = z
  .object({ project_id: z.string().max(64).optional(), kb_id: z.string().max(64).optional() })
  .strict();
export type MoveAccept = z.infer<typeof MoveAcceptSchema>;
