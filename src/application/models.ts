import type { Capabilities, EngineId, ModelOption } from "../domain/types";

export function replaceCatalogue(capabilities: Capabilities, fetchedModels: ModelOption[]) {
  if (!fetchedModels.length) return fetchedModels;
  const selectedModel = capabilities.modelOptions?.find((model) => model.id === capabilities.selectedModel);
  if (selectedModel && !fetchedModels.some((model) => model.id === selectedModel.id)) fetchedModels.push(selectedModel);
  capabilities.modelOptions = fetchedModels;
  capabilities.models = fetchedModels.map((model) => model.id);
  return fetchedModels;
}

export const modelsKey = (engine: EngineId) => `desktop:models:${engine}`;
export const automaticModelKey = (conversationId: string) => `automatic-model:${conversationId}`;

const splitModelVersion = (id: string) => {
  const versionParts: number[] = [];
  const family = id
    .toLowerCase()
    .replace(/\b\d+(?:[.-]\d+)*\b/g, (version) => {
      versionParts.push(...version.split(/[.-]/).map(Number));
      return "";
    })
    .replace(/[-_.\s]+/g, "-")
    .replace(/^-|-$/g, "");
  return { family, parts: versionParts };
};

function compareVersionParts(leftVersion: number[], rightVersion: number[]) {
  for (let i = 0; i < Math.max(leftVersion.length, rightVersion.length); i++) {
    const delta = (leftVersion[i] ?? 0) - (rightVersion[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

export function isNewerModel(modelId: string, previousId: string): boolean {
  const model = splitModelVersion(modelId);
  const previous = splitModelVersion(previousId);
  return (
    model.family === previous.family &&
    previous.parts.length > 0 &&
    compareVersionParts(model.parts, previous.parts) > 0
  );
}

export function newestModelIds(models: readonly ModelOption[]): Set<string> {
  const versions = models.map(model => splitModelVersion(model.id));
  const newestByFamily = new Map<string, number[]>();
  for (const { family, parts } of versions) {
    const previous = newestByFamily.get(family);
    if (parts.length && (!previous || compareVersionParts(parts, previous) > 0)) newestByFamily.set(family, parts);
  }
  const ids = new Set<string>();
  versions.forEach(({ family, parts }, index) => {
    const latest = newestByFamily.get(family);
    if (parts.length && latest && compareVersionParts(parts, latest) === 0) ids.add(models[index]!.id);
  });
  return ids;
}

export function newestModel(
  models: ModelOption[],
  base = models.find((model) => model.isDefault)?.id,
) {
  if (!base) return;
  const source = splitModelVersion(base);
  if (!source.parts.length) return;
  return models.reduce<ModelOption | undefined>(
    (best, model) => {
      const candidate = splitModelVersion(model.id);
      if (candidate.family !== source.family || !candidate.parts.length)
        return best;
      if (!best) return model;
      return compareVersionParts(candidate.parts, splitModelVersion(best.id).parts) > 0 ? model : best;
    },
    models.find((model) => model.id === base),
  );
}

type Preferences = {
  preference(key: string): string | undefined | null;
  setPreference(key: string, value: string): void;
};

export class CatalogueRefresh {
  private refreshesInFlight = new Map<EngineId, Promise<boolean>>();
  private checkedAt = new Map<EngineId, number>();
  constructor(private ttl = 10 * 60_000, private now = Date.now) {}

  refresh(engine: EngineId, store: Preferences, list: () => Promise<ModelOption[]>, force = false) {
    const inFlight = this.refreshesInFlight.get(engine);
    if (inFlight) return inFlight;
    if (!force && this.isFresh(engine)) return Promise.resolve(false);
    this.checkedAt.set(engine, this.now());
    const originalCatalogue = store.preference(modelsKey(engine));
    const refresh = Promise.resolve()
      .then(list)
      .then((fetchedModels) =>
        saveCatalogueIfUnchanged(store, modelsKey(engine), originalCatalogue, fetchedModels))
      .catch(() => false)
      .finally(() => this.refreshesInFlight.delete(engine));
    this.refreshesInFlight.set(engine, refresh);
    return refresh;
  }

  private isFresh(engine: EngineId) {
    const lastCheckedAt = this.checkedAt.get(engine);
    return lastCheckedAt !== undefined && this.now() - lastCheckedAt < this.ttl;
  }
}

function saveCatalogueIfUnchanged(
  store: Preferences,
  key: string,
  originalCatalogue: string | undefined | null,
  fetchedModels: ModelOption[],
) {
  const models = fetchedModels.filter((model) => model && typeof model.id === "string" &&
    typeof model.name === "string" && Array.isArray(model.efforts));
  if (!models.length) return false;
  const serializedCatalogue = JSON.stringify(models);
  const currentCatalogue = store.preference(key);
  if (currentCatalogue !== originalCatalogue || serializedCatalogue === currentCatalogue) return false;
  store.setPreference(key, serializedCatalogue);
  return true;
}
