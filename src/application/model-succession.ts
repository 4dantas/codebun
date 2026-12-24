import type { Availability, Conversation, EngineId, ModelOption } from "../domain/types";
import type { Preferences } from "../ports/persistence";
import { isNewerModel, newestModel } from "./models";
import { publicModelFacts } from "./public-model-facts";
import { profiles } from "../domain/models/catalog";
import { modelFamily, modelVersion } from "../domain/models/family";
import { publicFactsKey } from "../domain/models/public-facts";
import type { ModelPrice } from "../domain/models/types";
import { t } from "../i18n/core";

type PreferenceReader = Pick<Preferences, "preference">;
type ModelSettings = Pick<Conversation, "model" | "effort" | "ultracode">;
interface RememberedModel {
  settings: ModelSettings;
  exactModel?: string;
}
type ReadModels = (engine: EngineId) => ModelOption[];

export const exactModelKey = (conversationId: string) =>
  `exact-model:${conversationId}`;

function versionPrice(
  store: PreferenceReader,
  modelId: string,
): ModelPrice | undefined {
  const published = publicModelFacts(store, modelId)?.price;
  if (published) return published;
  const family = modelFamily(modelId);
  const profile = profiles.find((candidate) => candidate.family === family);
  return profile?.checkedVersion === modelVersion(modelId)
    ? profile.facts.price
    : undefined;
}

function isKnownToCostMore(
  store: PreferenceReader,
  modelId: string,
  previousId: string,
) {
  const price = versionPrice(store, modelId);
  const previous = versionPrice(store, previousId);
  return (
    !!price &&
    !!previous &&
    (price.input > previous.input || price.output > previous.output)
  );
}

export function hasNewerVersion(models: ModelOption[], modelId: string) {
  const newest = newestModel(models, modelId);
  return !!newest && isNewerModel(newest.id, modelId);
}

export function successionNote(
  successor: string | undefined,
  previousModel: string | undefined,
  openedModel: string | undefined,
): string | undefined {
  return successor && previousModel && openedModel === successor
    ? t("core.modelSucceeded", { from: previousModel, to: openedModel })
    : undefined;
}

function newestAffordableModel(
  store: PreferenceReader,
  models: ModelOption[],
  modelId: string,
): ModelOption | undefined {
  const affordable = models.filter(
    ({ id }) => !isKnownToCostMore(store, id, modelId),
  );
  return newestModel(affordable, modelId);
}

export function succeedingModel(
  store: PreferenceReader,
  models: ModelOption[],
  modelId: string,
): ModelOption | undefined {
  const newest = newestAffordableModel(store, models, modelId);
  return newest && isNewerModel(newest.id, modelId) ? newest : undefined;
}

export function automaticModel(
  store: PreferenceReader,
  models: ModelOption[],
): string | undefined {
  const defaultModel = models.find(({ isDefault }) => isDefault)?.id;
  return defaultModel && newestAffordableModel(store, models, defaultModel)?.id;
}

export function rememberedModelSettings(
  store: PreferenceReader,
  engine: EngineId,
): RememberedModel {
  let saved: Record<string, unknown> = {};
  try {
    saved =
      JSON.parse(store.preference(`engine-model-settings:${engine}`) || "{}") ??
      {};
  } catch {}
  const chosenModel =
    typeof saved.model === "string" && saved.automatic !== true
      ? saved.model
      : undefined;
  return {
    settings: {
      ...(chosenModel && { model: chosenModel }),
      ...(typeof saved.effort === "string" ? { effort: saved.effort } : {}),
      ...(saved.ultracode === true ? { ultracode: true } : {}),
    },
    exactModel: saved.exact === true ? chosenModel : undefined,
  };
}

export function withSucceedingModels(
  store: PreferenceReader,
  availability: Availability,
  readModels: ReadModels,
): Availability {
  if (!availability.models) return availability;
  const models: Availability["models"] = {};
  for (const [engine, allowed] of Object.entries(availability.models) as [
    EngineId,
    string[],
  ][]) {
    const offered = readModels(engine);
    const known = new Set(
      availability.knownModels?.[engine]?.map(publicFactsKey),
    );
    const successors = allowed.flatMap((modelId) => {
      const successor = succeedingModel(store, offered, modelId)?.id;
      return successor && !known.has(publicFactsKey(successor)) ? [successor] : [];
    });
    models[engine] = [...new Set([...allowed, ...successors])];
  }
  return { ...availability, models };
}

export function withKnownModels(
  availability: Availability,
  readModels: ReadModels,
): Availability {
  if (!availability.models) return availability;
  const knownModels: Availability["knownModels"] = {};
  for (const engine of Object.keys(availability.models) as EngineId[])
    knownModels[engine] = readModels(engine).map(({ id }) => id);
  return { ...availability, knownModels };
}
