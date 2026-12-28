import type { z } from "zod";
import type { ProjectDefaultPolicy, ToolOptions } from "./tools.js";

export function defineTool<const Name extends string, Schema extends z.ZodObject>(
  definition: {
    name: Name;
    description: string;
    inputSchema: Schema;
    projectDefault?: ProjectDefaultPolicy;
    requiresSession?: boolean;
  },
  handle: (input: z.output<Schema>, options: ToolOptions) => Promise<unknown>,
) {
  return {
    ...definition,
    execute: async (args: unknown, options: ToolOptions) =>
      JSON.stringify(await handle(definition.inputSchema.parse(args), options)),
  };
}
