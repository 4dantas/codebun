import { z } from "zod";
import { taskKinds } from "../../../../src/domain/models/types";

export const maxDelegates = 3;

export const step = z
  .object({
    title: z.string().trim().min(1).max(300),
    status: z.enum(["pending", "in_progress", "done", "blocked"]),
  })
  .strict();

export const actionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("delegate"),
      wait: z.boolean().optional(),
      tasks: z
        .array(
          z
            .object({
              prompt: z.string().trim().min(1).max(8000),
              task: z.enum(taskKinds),
              editing: z.boolean().default(false),
              name: z.string().trim().min(1).max(50).optional(),
              machine_id: z.string().min(1).optional(),
              write_paths: z.array(z.string().min(1)).max(64).optional(),
              requires_applied: z.array(z.string().min(1)).max(32).optional(),
              depends_on: z.array(z.string().min(1)).max(32).optional(),
              retry_of: z.string().min(1).optional(),
              requires: z
                .object({
                  tools: z
                    .array(
                      z
                        .string()
                        .regex(/^[a-zA-Z0-9_.+-]+$/)
                        .max(50),
                    )
                    .max(16)
                    .optional(),
                  browser: z.boolean().optional(),
                  tests: z.boolean().optional(),
                })
                .strict()
                .optional(),
            })
            .strict(),
        )
        .min(1)
        .max(maxDelegates),
    })
    .strict(),
  z.object({ action: z.literal("wait"), task: z.string().min(1) }).strict(),
  z
    .object({ action: z.literal("interrupt"), task: z.string().min(1) })
    .strict(),
  z
    .object({
      action: z.literal("apply"),
      task: z.string(),
      revision: z.string(),
    })
    .strict(),
  z
    .object({ action: z.literal("steps"), steps: z.array(step).min(1).max(24) })
    .strict(),
  z
    .object({
      action: z.enum(["complete", "blocked"]),
      evidence: z.string().trim().min(1).max(8000),
    })
    .strict(),
]);

export function remoteAction(text: string, nonce: string) {
  if (!text.trimStart().startsWith("{")) return;
  let envelope: { codebun?: unknown; request?: { action?: unknown } };
  try {
    envelope = JSON.parse(text);
  } catch {
    return;
  }
  if (envelope.codebun !== nonce) return;
  const parsed = z
    .object({ codebun: z.literal(nonce), request: actionSchema })
    .strict()
    .safeParse(envelope);
  if (parsed.success) return parsed.data.request;
  const problem = parsed.error.issues
    .map((issue) => [issue.path.join("."), issue.message].join(": "))
    .join("; ");
  return {
    action: "invalid" as const,
    problem,
    requested: envelope.request?.action,
  };
}
