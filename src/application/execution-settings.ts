import {
  checkExecutionSettings,
  executionScopes,
  machineListFields,
  resolveExecutionSettings,
  type ExecutionScope,
  type ExecutionSettings,
  type ExecutionSnapshot,
  type ExecutionUpdate,
} from "../domain/execution-settings";
import type { Preferences } from "../ports/persistence";
import { MACHINE_WORKSPACE_ID } from "../domain/workspace-scope";
import { projectSpace, readSpaces } from "./project-spaces";
import {
  adoptLegacyTargets,
  executionSettingsKey,
  projectPolicyKey,
  readLevel,
  PROJECT_ONLY_POLICY,
  SPACE_AND_PROJECT_POLICY,
} from "./execution-settings-levels";

interface ExecutionInventory {
  machines: ExecutionSnapshot["machines"];
  local?: ExecutionSnapshot["local"];
}

export { projectPolicyKey } from "./execution-settings-levels";

export function readExecutionSettings(
  store: Preferences,
  projectId: string,
  conversationId: string,
  { machines, local }: ExecutionInventory,
): ExecutionSnapshot {
  const policy = store.preference(projectPolicyKey(projectId));
  const ignoresSpaceRules = policy === PROJECT_ONLY_POLICY;
  const owners = {
    spaceId: projectSpace(readSpaces(store, true), projectId),
    projectId,
    conversationId,
  };
  const stored = {
    global: readLevel(store, "global", owners),
    space: readLevel(store, "space", owners),
    project: readLevel(store, "project", owners),
    conversation:
      ignoresSpaceRules || policy === SPACE_AND_PROJECT_POLICY
        ? { settings: {}, hasLegacyTarget: false }
        : readLevel(store, "conversation", owners),
  };
  adoptLegacyTargets([
    stored.global,
    ...(ignoresSpaceRules ? [] : [stored.space]),
    stored.project,
    stored.conversation,
  ]);
  if (ignoresSpaceRules) adoptLegacyTargets([stored.space]);
  const layers = {
    global: stored.global.settings,
    space: stored.space.settings,
    project: stored.project.settings,
    conversation: stored.conversation.settings,
  };
  return {
    ...layers,
    ...owners,
    ...(ignoresSpaceRules && { ignoresSpaceRules }),
    ...(local ? { local } : {}),
    machines,
    effective: resolveExecutionSettings(
      ignoresSpaceRules ? { ...layers, space: {} } : layers,
    ),
  };
}

function canSelectTarget(
  settings: ExecutionSettings,
  current: ExecutionSnapshot,
  scope: ExecutionScope,
) {
  const { target } = settings;
  if (
    !target ||
    target === "auto" ||
    target === "local" ||
    target === current[scope].target
  )
    return true;
  const machine = current.machines.find((candidate) => candidate.id === target);
  return !!machine && machine.kind !== "virtual";
}

export function saveExecutionSettings(
  store: Preferences,
  current: ExecutionSnapshot,
  request: ExecutionUpdate,
) {
  checkUpdateOwners(current, request);
  const supplied = checkExecutionSettings(request.settings);
  if (request.useProjectPolicy === true || request.useSpacePolicy === true) {
    saveProjectPolicy(store, current, request, supplied);
    return;
  }
  const settings = mergeSettings(current, request, supplied);
  checkMachineSettings(settings, current, request.scope);
  const { target, ...fields } = settings;
  store.setPreference(
    executionSettingsKey(request.scope, current),
    JSON.stringify({ ...fields, browserTarget: target ?? null }),
  );
}

function isScopeAvailable(current: ExecutionSnapshot, scope: ExecutionScope) {
  if (!executionScopes.includes(scope)) return false;
  if (scope !== "global" && !current.projectId) return false;
  return scope !== "space" ||
    (!!current.spaceId && current.projectId !== MACHINE_WORKSPACE_ID);
}

function checkUpdateOwners(current: ExecutionSnapshot, request: ExecutionUpdate) {
  if (!isScopeAvailable(current, request.scope))
    throw new Error("Invalid execution scope");
  for (const ownerField of ["spaceId", "projectId", "conversationId"] as const)
    if (request[ownerField] !== current[ownerField])
      throw new Error(`Execution settings target another ${ownerField}`);
}

function saveProjectPolicy(
  store: Preferences,
  current: ExecutionSnapshot,
  request: ExecutionUpdate,
  supplied: ExecutionSettings,
) {
  const asksBothPolicies = request.useProjectPolicy === true && request.useSpacePolicy === true;
  const changesSettings = request.field !== undefined || Object.keys(supplied).length > 0;
  if (request.scope !== "project" || asksBothPolicies || changesSettings)
    throw new Error("Invalid execution policy change");
  store.setPreference(
    projectPolicyKey(current.projectId),
    request.useSpacePolicy ? SPACE_AND_PROJECT_POLICY : PROJECT_ONLY_POLICY,
  );
}

function mergeSettings(
  current: ExecutionSnapshot,
  { scope, field }: ExecutionUpdate,
  supplied: ExecutionSettings,
): ExecutionSettings {
  if (field === undefined) return supplied;
  if (!Object.hasOwn(current.effective, field)) throw new Error("Invalid execution field");
  return checkExecutionSettings({ ...current[scope], [field]: supplied[field] });
}

function checkMachineSettings(
  settings: ExecutionSettings,
  current: ExecutionSnapshot,
  scope: ExecutionScope,
) {
  const registered = current.machines.filter((machine) => machine.kind !== "virtual");
  const isUnknownTarget = (listField: (typeof machineListFields)[number], target: string) =>
    !registered.some((machine) => machine.id === target) &&
    !current[scope][listField]?.includes(target);
  for (const listField of machineListFields)
    if (settings[listField]?.some((target) => isUnknownTarget(listField, target)))
      throw new Error(`Invalid execution setting: ${listField}`);
  if (!canSelectTarget(settings, current, scope))
    throw new Error("Invalid execution setting: target");
}
