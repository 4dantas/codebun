import type { Preferences } from "../ports/persistence";
import {
  publicFactsKey,
  type PublicFactsByModel,
  type PublicModelFacts,
} from "../domain/models/public-facts";

export const publicFactsPreference = "public-model-facts";

export interface SavedFacts {
  fetchedAt: number;
  models: PublicFactsByModel;
}

let parsedFacts: { serialized: string; saved: SavedFacts } | undefined;

export function readSavedFacts(
  store: Pick<Preferences, "preference">,
): SavedFacts | undefined {
  const serialized = store.preference(publicFactsPreference);
  if (!serialized) return;
  if (parsedFacts?.serialized === serialized) return parsedFacts.saved;
  try {
    const saved = JSON.parse(serialized) as SavedFacts;
    if (typeof saved?.fetchedAt !== "number" || !saved.models) return;
    saved.models = Object.fromEntries(
      Object.entries(saved.models).filter(([, facts]) => !!facts),
    );
    parsedFacts = { serialized, saved };
    return saved;
  } catch {}
}

export function publicModelFacts(
  store: Pick<Preferences, "preference">,
  modelId: string,
): PublicModelFacts | undefined {
  const models = readSavedFacts(store)?.models;
  const key = publicFactsKey(modelId);
  return (models && Object.hasOwn(models, key) && models[key]) || undefined;
}
