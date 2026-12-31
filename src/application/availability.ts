import { t } from "../i18n/core";
import type { Preferences } from "../ports/persistence";
import { providerEngine, type AccountEngineId, type Availability, type EngineId } from "../domain/types";
import { projectSpace, readSpaces } from "./project-spaces";
import { readAgentAccounts } from "./agent-accounts";
import { isAccountEngine, isEngine } from "../domain/types";

const invalidAvailability = () => new Error(t("core.availabilityInvalid"));

function uniqueValidIds(list: unknown, isValid: (id: string) => boolean) {
  return Array.isArray(list) &&
    list.length &&
    list.every((id) => typeof id === "string" && isValid(id))
    ? [...new Set(list as string[])]
    : undefined;
}

function checkAgents(agents: unknown): EngineId[] {
  const checked = uniqueValidIds(agents, isEngine) as EngineId[] | undefined;
  if (!checked) throw invalidAvailability();
  return checked;
}

function checkModelsByEngine(
  modelsByEngine: unknown,
  isEmptyListIgnored: boolean,
): Availability["models"] {
  if (typeof modelsByEngine !== "object" || !modelsByEngine || Array.isArray(modelsByEngine))
    throw invalidAvailability();
  let checked: Availability["models"];
  for (const [engine, list] of Object.entries(modelsByEngine)) {
    if (isEmptyListIgnored && !list?.length) continue;
    const models = uniqueValidIds(list, (id) => !!id.trim());
    if (!isEngine(engine) || !models) throw invalidAvailability();
    (checked ??= {})[engine] = models;
  }
  return checked;
}

export function checkAvailability(value: unknown): Availability {
  const requested = (value ?? {}) as Availability;
  if (typeof requested !== "object" || Array.isArray(requested))
    throw invalidAvailability();
  const checked: Availability = {};
  if (requested.agents !== undefined) checked.agents = checkAgents(requested.agents);
  for (const field of ["models", "knownModels"] as const) {
    if (requested[field] === undefined) continue;
    const models = checkModelsByEngine(requested[field], field === "knownModels");
    if (models) checked[field] = models;
  }
  return checked;
}
export function availabilityWithoutAccount(availability: Availability, account: AccountEngineId): Availability {
  const { agents, models, knownModels } = availability;
  const remaining = agents?.filter(engine => engine !== account);
  const { [account]: _, ...otherModels } = models ?? {};
  const { [account]: __, ...otherKnownModels } = knownModels ?? {};
  return {
    ...(remaining && { agents: remaining.length ? remaining : [providerEngine(account)] }),
    ...(Object.keys(otherModels).length && { models: otherModels }),
    ...(Object.keys(otherKnownModels).length && { knownModels: otherKnownModels }),
  };
}
export function sessionAvailabilityWithoutAccount(
  session: Availability,
  project: Availability,
  account: AccountEngineId,
): Availability {
  const remaining = availabilityWithoutAccount(session, account);
  const projectAgents = availabilityWithoutAccount(project, account).agents;
  const isNothingLeft = projectAgents && remaining.agents && !remaining.agents.some(engine => projectAgents.includes(engine));
  return isNothingLeft ? { ...remaining, agents: projectAgents } : remaining;
}
export const availabilityKeyPrefix = "availability:";
export const spaceAgentsKeyPrefix = "space-agents:";
export const availabilityKey = (workspaceId: string) =>
  `${availabilityKeyPrefix}${workspaceId}`;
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

function spaceKey(store: Preferences, workspaceId: string) {
  return `${spaceAgentsKeyPrefix}${projectSpace(readSpaces(store), workspaceId)}`;
}

export function spaceAvailability(store: Preferences, workspaceId: string, engines: EngineId[]): Availability {
  const space = projectSpace(readSpaces(store), workspaceId);
  const overrides = JSON.parse(store.preference(spaceKey(store, workspaceId)) || "{}");
  const accounts = readAgentAccounts(store);
  const agents = engines.filter(engine => {
    if (typeof overrides[engine] === "boolean") return overrides[engine];
    return !isAccountEngine(engine) || accounts.some(account => account.id === engine && account.space === space);
  });
  return agents.length === engines.length ? {} : { agents };
}

export function saveSpaceAvailability(store: Preferences, workspaceId: string, engines: EngineId[], chosen?: Availability) {
  const key = spaceKey(store, workspaceId);
  const overrides = JSON.parse(store.preference(key) || "{}");
  for (const engine of engines) overrides[engine] = chosen?.agents?.includes(engine) ?? true;
  store.setPreference(key, JSON.stringify(overrides));
}

export function permittedEngines(store: Preferences, workspaceId: string, engines: EngineId[], session?: Availability) {
  const space = spaceAvailability(store, workspaceId, engines);
  const project = workspaceAvailability(store, workspaceId);
  return engines.filter(engine => [space, project, session].every(scope =>
    !scope?.agents || scope.agents.includes(engine)));
}
