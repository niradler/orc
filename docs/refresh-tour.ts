import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

execFileSync("magick", ["-version"], { timeout: 5000, windowsHide: true });
const result = execFileSync(
  process.execPath,
  ["packages/web/scripts/run-e2e.ts", "tests/e2e/docs-tour.e2e.ts", "--workers=1"],
  {
    cwd: resolve(import.meta.dirname, ".."),
    env: { ...process.env, PW_SHARDS: "1", ORC_DOCS_CAPTURE: "1" },
    timeout: 240000,
    windowsHide: true,
    maxBuffer: 20_000_000,
    encoding: "utf8",
  },
);
console.log(result.slice(result.lastIndexOf("Running ")));
