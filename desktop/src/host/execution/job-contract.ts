import {
  executionCommands,
  recipeSchema,
} from "../../../../src/domain/project-recipe";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { z } from "zod";
import { promptSchema, replySchema } from "./job";
import { isProjectFile } from "./project";

export const executionPath = "/v1/execute";

export const maxRequestBytes = 32 * 1024 * 1024;

export const jobSchema = z
  .object({
    engine: z.string().min(1).max(200),
    model: z.string().max(256).optional(),
    effort: z.string().max(64).optional(),
    prompt: promptSchema,
    readOnly: z.boolean(),
    recipe: recipeSchema
      .pick({ tools: true, prepare: true, verify: true })
      .optional(),
    completion: z
      .object({
        nonce: z.string().uuid(),
        checks: executionCommands.max(12),
      })
      .strict()
      .optional(),
    files: z.record(z.string().refine(isProjectFile), z.string().base64()),
    limits: z
      .object({
        cpu: z.number().int().min(1).max(32).nullable(),
        memoryMiB: z.number().int().min(512).max(65536).nullable(),
        diskGiB: z.number().int().min(1).max(512).nullable(),
        internet: z.boolean(),
        lan: z.boolean(),
        credentials: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .refine((job) => !job.completion || (job.recipe && !job.readOnly));

export function parseReply(reply: unknown) {
  const parsed = replySchema.safeParse(reply);
  if (!parsed.success)
    throw new OutcomeUnknownError(t("execution.invalidReply"));
  return parsed.data;
}
