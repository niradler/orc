import type { z } from "zod";

type VariantContext = {
  issues: z.core.$ZodRawIssue[];
  addIssue(issue: { code: "custom"; message: string; path: PropertyKey[] }): void;
};

export function checkVariant(
  schema: z.ZodType,
  input: unknown,
  ctx: VariantContext,
  use: string,
): void {
  const result = schema.safeParse(input);
  if (result.success) return;
  const reported = new Set(ctx.issues.map((issue) => JSON.stringify(issue.path ?? [])));
  for (const issue of result.error.issues)
    if (!reported.has(JSON.stringify(issue.path)))
      ctx.addIssue({ code: "custom", message: `${use}: ${issue.message}`, path: issue.path });
}
