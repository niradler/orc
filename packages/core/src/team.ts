import { z } from "zod";
import { AgentInstanceIdSchema } from "./chat.js";
import { InventoryProfileSchema } from "./session-messages.js";

const label = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[\p{L}\p{N} _.-]+$/u);
const endpoint = z
  .string()
  .max(512)
  .url()
  .refine((value) => {
    const u = URL.parse(value);
    return (
      !!u &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      u.pathname === "/" &&
      (u.protocol === "https:" || (u.protocol === "http:" && u.hostname === "127.0.0.1"))
    );
  }, "Use an HTTPS origin or HTTP on 127.0.0.1 for development");
const credential = z.string().min(32).max(4096);
const tokenId = z.string().min(1).max(64);
export const TeamKeySchema = z
  .object({
    issuer: z.uuid(),
    key: z.string().regex(/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/),
  })
  .strict();
export const TeamTargetSchema = z.union([
  AgentInstanceIdSchema,
  z
    .string()
    .startsWith("profile:")
    .refine((v) => InventoryProfileSchema.safeParse(v.slice(8)).success),
]);
export const TeamFields = z
  .object({
    peer: label,
    agent: TeamTargetSchema.default("team"),
    project: z.string().trim().min(1).max(120),
    action: z.enum(["status", "message"]).default("status"),
    message: z.string().trim().min(1).max(4000).optional(),
    request_id: z
      .uuid()
      .optional()
      .describe("Reuse the original request ID to recover an existing result"),
  })
  .strict();
export const validTeamMessage = (v: { action: string; message?: string | undefined }) =>
  (v.action === "message") === (v.message !== undefined);
export const TeamRequestSchema = TeamFields.refine(validTeamMessage, {
  message: "Provide a question only for message requests.",
});
export type TeamRequest = z.infer<typeof TeamRequestSchema>;
const token = z
  .object({
    id: tokenId,
    name: label,
    peer: z.uuid(),
    purpose: z.enum(["a2a", "membership"]),
    expires: z.number().int().positive(),
  })
  .strict();
const trust = TeamKeySchema.extend({ url: endpoint });
const connection = z
  .object({ name: label, peer: z.uuid(), url: endpoint, auth: z.enum(["direct", "team"]) })
  .strict();
const grant = z
  .object({
    credentialId: z.uuid().optional(),
    peer: z.uuid(),
    auth: z.enum(["direct", "team"]),
    agent: TeamTargetSchema,
    project: tokenId,
    access: z.enum(["status", "message", "full"]),
  })
  .strict();
export type TeamGrant = z.infer<typeof grant>;
export type TeamConnection = z.infer<typeof connection>;
export type TeamToken = z.infer<typeof token>;
export const TeamSettingsSchema = z.object({
  installation: z.uuid(),
  issuer: TeamKeySchema.nullable(),
  trust: trust.nullable(),
  tokens: z.array(token),
  connections: z.array(connection),
  grants: z.array(grant),
});
export type TeamSettings = z.infer<typeof TeamSettingsSchema>;
export const TeamChangeSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("issuer") }).strict(),
  token.omit({ id: true }).extend({ op: z.literal("mint") }),
  z.object({ op: z.literal("revoke"), id: tokenId }).strict(),
  z
    .object({ op: z.literal("trust"), authority: trust, credential: credential.optional() })
    .strict(),
  z.object({ op: z.literal("leave") }).strict(),
  z.object({ op: z.literal("connect"), connection, credential: credential.optional() }).strict(),
  z.object({ op: z.literal("disconnect"), peer: z.uuid() }).strict(),
  z.object({ op: z.literal("grant"), grant }).strict(),
  z
    .object({
      op: z.literal("grantAgents"),
      grant: grant.omit({ agent: true }),
      agents: z
        .array(TeamTargetSchema)
        .min(1)
        .max(100)
        .refine((ids) => new Set(ids).size === ids.length, "Select each agent once"),
    })
    .strict(),
  z.object({ op: z.literal("deny"), grant }).strict(),
]);
export type TeamChange = z.infer<typeof TeamChangeSchema>;
export const TeamChangeResultSchema = z.object({
  settings: TeamSettingsSchema,
  credential: z.string().optional(),
});
