import { join, resolve } from "node:path";
import { orcHome } from "./home.js";

export function getPackagesDir(): string {
  return process.env.ORC_PACKAGES_DIR
    ? resolve(process.env.ORC_PACKAGES_DIR)
    : join(orcHome(), "packages");
}
