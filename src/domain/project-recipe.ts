import { z } from "zod";

const text = z
  .string()
  .min(1)
  .max(512)
  .refine((part) => !!part.trim() && !part.includes("\0"));
export const executionCommands = z.array(z.array(text).min(1).max(32));
const commands = executionCommands.max(12);
const paths = z.array(text).max(128);
const limit = z.number().int().positive().safe().optional();

export const recipeSchema = z
  .object({
    files: paths.default([]),
    tools: z
      .array(z.string().regex(/^[a-zA-Z0-9_.+-]{1,64}$/))
      .max(32)
      .default([]),
    prepare: commands.default([]),
    verify: commands.default([]),
    integration: commands.optional(),
    goal: z
      .object({
        maxTurns: limit,
        maxAttempts: limit,
        maxMinutes: limit,
        maxTokens: limit,
        maxCostUsd: z.number().positive().finite().optional(),
        checks: commands.default([]),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ProjectRecipe = z.infer<typeof recipeSchema>;
export type GoalLimits = Omit<NonNullable<ProjectRecipe["goal"]>, "checks">;
export type RecipePreview = { fingerprint: string; enabled: boolean; changed?: boolean; summary: string };
export type ApprovedRecipe = ProjectRecipe & { fingerprint: string };
export const recipePath = ".codebun/recipe.json";
