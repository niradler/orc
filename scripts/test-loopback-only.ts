/**
 * A server without a loopback hostname listens on every network interface, so
 * Windows shows a firewall prompt for each worktree's own bun.exe. Fail the test
 * before it opens the port; product runtime is untouched.
 */
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function assertLoopback(options: { hostname?: string; unix?: unknown }): void {
  if (options.unix || LOOPBACK.has(options.hostname ?? "")) return;
  throw new Error(
    `Test servers must listen on this machine only: set hostname to "127.0.0.1" (got ${options.hostname ?? "none"})`,
  );
}

export function requireLoopbackServers(): void {
  const marker = Bun as typeof Bun & { __orcLoopbackOnly?: boolean };
  if (marker.__orcLoopbackOnly) return;
  marker.__orcLoopbackOnly = true;

  const serve = Bun.serve.bind(Bun) as (options: unknown) => unknown;
  Bun.serve = ((options: { hostname?: string; unix?: unknown }) => {
    assertLoopback(options);
    return serve(options);
  }) as unknown as typeof Bun.serve;
}
