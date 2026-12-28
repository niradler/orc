import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ConflictError, ValidationError } from "./errors.js";
import { orcHome } from "./home.js";

const identitySchema = z
  .object({ version: z.literal(1), id: z.uuid(), createdAt: z.iso.datetime() })
  .strict();

// An installation ID is a stable label. Possession is never proof of identity.
export function installationIdentity(cloneOf?: string) {
  const directory = join(orcHome(), "identity");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(directory).isSymbolicLink()) throw new ValidationError("Linked identity directory");
  const path = join(directory, "identity.json");
  function read() {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 4096) throw new Error();
      return identitySchema.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      throw new ValidationError(
        "Invalid installation identity. Restore identity.json from backup.",
      );
    }
  }
  if (cloneOf !== undefined) {
    if (!existsSync(path) || read().id !== cloneOf)
      throw new ConflictError("Expected the source installation ID for the copied home.");
  } else if (existsSync(path)) return read();
  const identity = {
    version: 1 as const,
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  };
  const target = cloneOf ? join(directory, `${identity.id}.tmp`) : path;
  try {
    writeFileSync(target, `${JSON.stringify(identity)}\n`, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  } catch (error) {
    if (!cloneOf && (error as NodeJS.ErrnoException).code === "EEXIST") return read();
    throw error;
  }
  if (cloneOf) renameSync(target, path);
  return identity;
}
