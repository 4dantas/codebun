import type { TaskResourceLimits } from "../../../../src/domain/execution-settings";
import type { ProjectRecipe } from "../../../../src/domain/project-recipe";
import type {
  VerificationCheck,
  UsageTotals,
} from "../../../../src/domain/types";
import { z } from "zod";

const maxTextLength = 2 * 1024 * 1024;
const maxPatchLength = 24 * 1024 * 1024;
const amount = z.number().finite().nonnegative().optional();
export const promptSchema = z.string().max(maxTextLength);
export const replySchema = z
  .object({
    text: z.string().max(maxTextLength),
    usage: z
      .object({
        inputTokens: amount,
        outputTokens: amount,
        cacheReadTokens: amount,
        cacheCreationTokens: amount,
        costUsd: amount,
      })
      .strict()
      .optional(),
    checks: z
      .array(
        z
          .object({
            command: z.string().max(20000),
            origin: z.literal("remote"),
            kind: z.enum(["test", "build", "lint", "typecheck", "custom"]),
            passed: z.boolean(),
          })
          .strict(),
      )
      .max(24)
      .optional(),
    patch: z.string().max(maxPatchLength).optional(),
  })
  .strict();

export interface ExecutionJob {
  recipe?: Pick<ProjectRecipe, "tools" | "prepare" | "verify">;
  completion?: { nonce: string; checks: string[][] };
  receipt?: string;
  displayId?: string;
  engine: string;
  model?: string;
  effort?: string;
  prompt: string;
  readOnly: boolean;
  files: Record<string, string>;
  limits: TaskResourceLimits & {
    internet: boolean;
    lan: boolean;
    credentials: boolean;
  };
}

export interface ExecutionReply {
  usage?: UsageTotals;
  checks?: VerificationCheck[];
  text: string;
  patch?: string;
}
