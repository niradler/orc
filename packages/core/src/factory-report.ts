import { z } from "zod";

const id = z.string().trim().min(1).max(128);

export const FactoryVerdictSchema = z.strictObject({
  outcome: id,
  summary: z.string().max(4000).optional(),
  evidence: z.array(z.string().trim().min(1).max(1024)).max(32).optional(),
  vars: z
    .record(z.string().min(1).max(256), z.unknown())
    .refine((value) => JSON.stringify(value).length <= 65_536, "Step output exceeds 64 KiB")
    .optional(),
});

export const FactoryReportSchema = FactoryVerdictSchema.extend({
  run_id: id.describe("Saved flow run ID from your assignment"),
  node_run_id: id.describe("The execution ID from your current visit, not an earlier one"),
  node: id.optional(),
});
