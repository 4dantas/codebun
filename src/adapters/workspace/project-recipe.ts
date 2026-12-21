import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  recipePath,
  recipeSchema,
  type ApprovedRecipe,
  type RecipePreview,
} from "../../domain/project-recipe";
import type { Preferences } from "../../ports/persistence";
import { t } from "../../i18n/core";

const maxRecipeBytes = 16384;
const recipeKey = (root: string) => "recipe:" + resolve(root);

function readRecipe(root: string): ApprovedRecipe | undefined {
  const file = join(root, recipePath);
  const metadata = lstatSync(file, { throwIfNoEntry: false });
  if (!metadata) return;
  if (
    !metadata.isFile() ||
    metadata.size > maxRecipeBytes ||
    realpathSync(file) !== join(realpathSync(root), recipePath)
  )
    throw new Error(t("execution.invalidRecipe"));
  const text = readFileSync(file, "utf8");
  try {
    return {
      ...recipeSchema.parse(JSON.parse(text)),
      fingerprint: createHash("sha256").update(text).digest("hex"),
    };
  } catch {
    throw new Error(t("execution.invalidRecipe"));
  }
}

export function previewRecipe(
  store: Preferences,
  root: string,
): RecipePreview | undefined {
  const approved = store.preference(recipeKey(root));
  try {
    const recipe = readRecipe(root);
    if (recipe) {
      const { fingerprint, ...settings } = recipe;
      return {
        fingerprint,
        enabled: approved === fingerprint,
        ...(approved && approved !== fingerprint ? { changed: true } : {}),
        summary: JSON.stringify(settings, null, 2),
      };
    }
  } catch {
    return unreadableRecipe(!!approved);
  }
  if (approved) return unreadableRecipe(true);
}

function unreadableRecipe(wasApproved: boolean): RecipePreview {
  return {
    fingerprint: "",
    enabled: false,
    ...(wasApproved ? { changed: true } : {}),
    summary: t("execution.invalidRecipe"),
  };
}

export function approveRecipe(
  store: Preferences,
  root: string,
  fingerprint: string,
) {
  if (fingerprint === "") return store.deletePreference(recipeKey(root));
  if (!fingerprint || readRecipe(root)?.fingerprint !== fingerprint)
    throw new Error(t("execution.invalidRecipe"));
  store.setPreference(recipeKey(root), fingerprint);
}

export function approvedRecipe(store: Preferences, root: string) {
  const fingerprint = store.preference(recipeKey(root));
  if (!fingerprint) return;
  const recipe = readRecipe(root);
  if (recipe?.fingerprint !== fingerprint)
    throw new Error(t("execution.invalidRecipe"));
  return recipe;
}
