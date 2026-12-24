import { z } from "@hono/zod-openapi";
import type { OrcConfig } from "@orcai/core/config";
import { ValidationError } from "@orcai/core/errors";
import {
  ALIAS_PATTERN,
  type ExecHost,
  execHostFor,
  listSshConfigHosts,
  resolveExecHost,
} from "@orcai/core/exec-host";

export const TerminalHostSchema = z.string().max(255).regex(ALIAS_PATTERN).nullable();
export const TerminalHostQuerySchema = z
  .union([z.literal(""), z.string().max(255).regex(ALIAS_PATTERN)])
  .optional();

export const BrowseQuerySchema = z.object({
  path: z.string().max(4096).default(""),
  host: TerminalHostQuerySchema,
  offset: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  filter: z.string().max(255).optional(),
});

export const BrowseListingSchema = z.object({
  host: z.string().nullable(),
  path: z.string(),
  parent: z.string().nullable(),
  directories: z.array(z.string()),
  total: z.number().int().nonnegative().optional(),
});

export function selectedTerminalHost(
  config: OrcConfig,
  alias: string | null | undefined,
): ExecHost {
  if (alias === undefined) return resolveExecHost(config);
  const hosts = [...new Set([config.ssh.host, ...listSshConfigHosts()].filter(Boolean))];
  if (alias && !hosts.includes(alias)) {
    throw new ValidationError(
      `Unknown SSH host "${alias}". Choose one configured in ~/.ssh/config: ${hosts.join(", ") || "none"}`,
    );
  }
  return execHostFor(alias, config);
}
