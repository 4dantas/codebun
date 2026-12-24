import type { Preferences } from "../ports/persistence";
import type { EngineId, ModelOption } from "../domain/types";
import {
  compactPublicFacts,
  publicFactsKey,
} from "../domain/models/public-facts";
import type { TaskKind, Tier } from "../domain/models/types";
import {
  publicFactsPreference,
  publicModelFacts,
  readSavedFacts,
  type SavedFacts,
} from "./public-model-facts";
import {
  hasProfileDecision,
  modelProfiles,
  proposeModelProfile,
} from "./model-profiles";

export type PublicModelSource = () => Promise<{
  providers: unknown;
  models: unknown;
}>;

type ModelStore = Pick<Preferences, "preference" | "setPreference">;

const refreshIntervalMs = 24 * 60 * 60_000;
const minimumListedModels = 20;
const strongShareOfTopScore = 0.9;
const balancedShareOfTopScore = 0.75;
const provenTasks: Record<Tier, TaskKind[]> = {
  fast: ["quick"],
  balanced: ["implement", "long"],
  strong: ["implement", "debug", "long"],
};

export async function refreshPublicModels(
  store: ModelStore,
  source: PublicModelSource,
  canSave: () => boolean = () => true,
  now = Date.now(),
): Promise<boolean> {
  const fetchedAt = readSavedFacts(store)?.fetchedAt;
  if (
    fetchedAt !== undefined &&
    fetchedAt <= now &&
    now - fetchedAt < refreshIntervalMs
  )
    return false;
  const { providers, models: benchmarks } = await source();
  const models = compactPublicFacts(providers, benchmarks);
  if (!canSave() || Object.keys(models).length < minimumListedModels)
    return false;
  const saved: SavedFacts = { fetchedAt: now, models };
  store.setPreference(publicFactsPreference, JSON.stringify(saved));
  return true;
}

function tierForScore(score: number, topScore: number): Tier {
  const share = score / topScore;
  if (share >= strongShareOfTopScore) return "strong";
  return share >= balancedShareOfTopScore ? "balanced" : "fast";
}

export function proposeDiscoveredModels(
  store: ModelStore,
  engine: EngineId,
  models: ModelOption[],
): string[] {
  const saved = readSavedFacts(store);
  if (!saved) return [];
  const topScore = Math.max(
    0,
    ...Object.values(saved.models).map(({ benchmark }) => benchmark?.score ?? 0),
  );
  const proposedFamilies: string[] = [];
  for (const { model, newest, profile } of modelProfiles(store, engine, models)) {
    const facts = publicModelFacts(store, model.id);
    const benchmark = facts?.benchmark;
    if (!newest || profile || !benchmark || model.id.includes("/")) continue;
    const family = publicFactsKey(model.id).split("@")[0]!;
    if (hasProfileDecision(store, family)) continue;
    const tier = tierForScore(benchmark.score, topScore);
    const date = new Date(saved.fetchedAt).toISOString().slice(0, 10);
    try {
      proposeModelProfile(store, {
        family,
        tier,
        goodAt: provenTasks[tier],
        facts: { vision: facts.vision, context: facts.context },
        sources: [
          {
            title: `${benchmark.name} ${benchmark.version}: ${benchmark.score}`,
            url: benchmark.source ?? "https://models.dev",
            date,
          },
          { title: "models.dev", url: "https://models.dev", date },
        ],
      });
      proposedFamilies.push(family);
    } catch {}
  }
  return proposedFamilies;
}
