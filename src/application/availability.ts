import { t } from "../i18n/core";
import type { Preferences } from "../ports/persistence";
import type { Availability, EngineId } from "../domain/types";
import { isEngine } from "../domain/types";

export function checkAvailability(value: unknown): Availability {
  const uniqueValidIds = (list: unknown, valid: (id: string) => boolean) =>
    Array.isArray(list) &&
    list.length &&
    list.every((id) => typeof id === "string" && valid(id))
      ? [...new Set(list as string[])]
      : undefined;
  const requested = (value ?? {}) as Availability;
  const checked: Availability = {};
  if (typeof requested !== "object" || Array.isArray(requested))
    throw new Error(t("core.availabilityInvalid"));
  if (requested.agents !== undefined) {
    checked.agents = uniqueValidIds(requested.agents, isEngine) as
      EngineId[] | undefined;
    if (!checked.agents) throw new Error(t("core.availabilityInvalid"));
  }
  if (requested.models !== undefined) {
    if (
      typeof requested.models !== "object" ||
      !requested.models ||
      Array.isArray(requested.models)
    )
      throw new Error(t("core.availabilityInvalid"));
    for (const [engine, list] of Object.entries(requested.models)) {
      const models = uniqueValidIds(list, (id) => !!id.trim());
      if (!isEngine(engine) || !models)
        throw new Error(t("core.availabilityInvalid"));
      (checked.models ??= {})[engine] = models;
    }
  }
  return checked;
}
export const availabilityKey = (workspaceId: string) =>
  `availability:${workspaceId}`;
export function workspaceAvailability(
  store: Preferences,
  workspaceId: string,
): Availability {
  try {
    return checkAvailability(
      JSON.parse(store.preference(availabilityKey(workspaceId)) || "{}"),
    );
  } catch {
    return {};
  }
}
