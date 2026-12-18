import { z } from "zod";
import { ID_LEN } from "./id-format.js";

export const PortForwardIdSchema = z.string().regex(new RegExp(`^[a-z0-9]{${ID_LEN}}$`));

const publicOrigin = z
  .string()
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          (url.hostname === "127.0.0.1" ||
            url.hostname === "localhost" ||
            url.hostname.endsWith(".localhost"))))
    );
  }, "Use an HTTPS origin (HTTP is allowed only on loopback)")
  .transform((value) => new URL(value).origin);

function normalizeHostnameTemplate(value: string): string | null {
  const parts = /^(https?):\/\/([a-z0-9.-]*)\{id\}([a-z0-9.-]*)(?::([0-9]+))?\/?$/i.exec(value);
  if (!parts) return null;
  const hostname = `${parts[2]}{id}${parts[3]}`.toLowerCase();
  const probe = hostname.replace("{id}", "x".repeat(ID_LEN));
  const labels = probe.replace(/\.$/, "").split(".");
  if (
    probe.length > 253 ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    return null;
  const parsed = publicOrigin.safeParse(`${parts[1]}://${probe}${parts[4] ? `:${parts[4]}` : ""}`);
  if (!parsed.success) return null;
  const url = new URL(parsed.data);
  return `${url.protocol}//${hostname}${url.port ? `:${url.port}` : ""}`;
}

export const PortProxySettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    dashboard_origin: publicOrigin.optional(),
    hostname_template: z
      .string()
      .max(2048)
      .transform((value, context) => {
        const normalized = normalizeHostnameTemplate(value);
        if (normalized !== null) return normalized;
        context.addIssue({
          code: "custom",
          message: "Use an origin with one {id} in an ASCII hostname",
        });
        return z.NEVER;
      })
      .optional(),
    allowed_ports: z.array(z.number().int().min(1024).max(65535)).max(256).default([]),
    max_ttl_minutes: z.number().int().min(1).max(1440).default(60),
    max_forwards: z.number().int().min(1).max(256).default(64),
  })
  .strict();

export const PortProxyConfigSchema = PortProxySettingsSchema;
export type PortProxySettings = z.infer<typeof PortProxySettingsSchema>;

export const PortForwardInputSchema = z
  .object({
    port: z.number().int().min(1024).max(65535),
    mode: z.enum(["hostname", "path"]),
    ttl_minutes: z.number().int().min(1).max(1440).default(60),
  })
  .strict();

export const PortForwardSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  port: z.number().int(),
  mode: z.enum(["hostname", "path"]),
  launch_url: z.string(),
  preview_url: z.string(),
  expires_at: z.number().int(),
});

export const PortForwardPageSchema = z.object({
  forwards: z.array(PortForwardSchema),
  capabilities: z.object({
    enabled: z.boolean(),
    reason: z.string().nullable(),
    hostname_available: z.boolean(),
    max_ttl_minutes: z.number().int(),
    allowed_ports: z.array(z.number().int()),
  }),
});

export type PortForwardInput = z.input<typeof PortForwardInputSchema>;
export type PortForward = z.infer<typeof PortForwardSchema>;
export type PortForwardPage = z.infer<typeof PortForwardPageSchema>;
