import type { EngineId, ModelOption } from "../domain/types";

const isModelOption = (candidate: any) =>
  candidate &&
  typeof candidate.id === "string" &&
  typeof candidate.name === "string" &&
  Array.isArray(candidate.efforts);

export class SavedCatalogues {
  private parsed = new Map<
    EngineId,
    { raw: string | undefined; models: ModelOption[] }
  >();

  constructor(
    private readonly savedText: (engine: EngineId) => string | undefined,
  ) {}

  read(engine: EngineId): ModelOption[] {
    const raw = this.savedText(engine);
    const previous = this.parsed.get(engine);
    if (previous && previous.raw === raw) return previous.models;
    let models: ModelOption[] = [];
    try {
      const stored: unknown = raw && JSON.parse(raw);
      if (Array.isArray(stored)) models = stored.filter(isModelOption);
    } catch {}
    this.parsed.set(engine, { raw, models });
    return models;
  }
}
