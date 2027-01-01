#!/usr/bin/env bun
import { startMcpBridge } from "./mcp-bridge.js";

if (!(await startMcpBridge(process.argv.slice(2)))) await import("./bin-entry.js");
