export function isJson(): boolean {
  return process.argv.includes("--json");
}

export function jsonOut(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function errorText(error: unknown): string {
  if (error && typeof error === "object" && "error" in error && typeof error.error === "string")
    return error.error;
  return error instanceof Error ? error.message : String(error);
}

export function commandError(...messages: unknown[]): void {
  console.error(...messages.map((m) => (typeof m === "object" ? errorText(m) : m)));
  process.exitCode = 1;
}

export function jsonErr(error: unknown): never {
  console.error(JSON.stringify({ error: errorText(error) }));
  process.exit(1);
}
