import { superviseServer } from "@orcai/core/process-supervisor";

if (await superviseServer()) await import("./runtime.js");
