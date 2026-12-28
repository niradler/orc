import { setDefaultTimeout } from "bun:test";

// The homelab runner is roughly four times slower than a dev machine on tests
// that probe agent binaries and round-trip SQLite (6.1s against 1.6s locally).
// Give every api test a bounded budget so machine load is not reported as a
// failure, while a real hang still fails.
setDefaultTimeout(20_000);

// Tests must never dial the production API port (the config default, 7700).
// Whatever else owns that port on a dev box can hang stray dials or amplify them
// into a socket cascade; with the prod daemon up, tests would create real human
// requests and run real rule actions against production. setupTestApp serves the
// app in-process, so outbound dialers (human-request waiters, rule actions, spec
// discovery, MCP) have no legitimate default target. Point ORC_API_BASE at an
// isolated loopback endpoint that answers 404 — a non-retryable failure, so waiters
// fail fast instead of polling a dead port until expiry. Files that need a live API
// override this with their own fixture server and restore it afterwards.
const probe = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => Response.json({ error: "isolated test endpoint" }, { status: 404 }),
});
process.env.ORC_API_BASE = `http://127.0.0.1:${probe.port}`;
process.on("exit", () => probe.stop(true));
