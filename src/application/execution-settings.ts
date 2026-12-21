import {
  checkExecutionSettings,
  executionScopes,
  isRemoteTarget,
  machineListFields,
  resolveExecutionSettings,
  type ExecutionScope,
  type ExecutionSettings,
  type ExecutionSnapshot,
  type ExecutionUpdate,
  type StoredExecutionLevel,
} from "../domain/execution-settings";
import type { Preferences } from "../ports/persistence";
import { MACHINE_WORKSPACE_ID } from "../domain/workspace-scope";
import { projectSpace, readSpaces } from "./project-spaces";

const PROJECT_ONLY_POLICY = "1";
const SPACE_AND_PROJECT_POLICY = "space";

type ExecutionOwners = Pick<
  ExecutionSnapshot,
  "spaceId" | "projectId" | "conversationId"
>;

function executionSettingsKey(
  scope: StoredExecutionLevel,
  owners: ExecutionOwners,
) {
  const ownerIdByScope = {
    global: "",
    space: owners.spaceId,
    project: owners.projectId,
    conversation: owners.conversationId,
  };
  return `execution-settings:${scope}:${ownerIdByScope[scope]}`;
}

function readBrowserSettings({ browserTarget, ...fields }: Record<string, unknown>) {
  return checkExecutionSettings({ ...fields, target: browserTarget ?? undefined });
}

type StoredLevel = { settings: ExecutionSettings; hasLegacyTarget: boolean };

function readLevel(
  store: Preferences,
  scope: StoredExecutionLevel,
  owners: ExecutionOwners,
): StoredLevel {
  const saved = store.preference(executionSettingsKey(scope, owners));
  if (saved === undefined) return { settings: {}, hasLegacyTarget: false };
  try {
    const stored = JSON.parse(saved);
    const hasBrowserTarget = stored && Object.hasOwn(stored, "browserTarget");
    return {
      settings: hasBrowserTarget ? readBrowserSettings(stored) : checkExecutionSettings(stored),
      hasLegacyTarget: !hasBrowserTarget,
    };
  } catch (cause) {
    throw new Error(`Corrupted execution settings at ${scope} level`, {
      cause,
    });
  }
}

function adoptLegacyTargets(levels: StoredLevel[]) {
  let legacyMode: ExecutionSettings["mode"] = "standard";
  let legacyTarget: string | undefined;
  for (const { settings, hasLegacyTarget } of levels) {
    if (hasLegacyTarget) {
      const choosesPlacement = settings.mode !== undefined || settings.target !== undefined;
      if (legacyMode !== "isolated") legacyMode = settings.mode ?? legacyMode;
      legacyTarget = settings.target ?? legacyTarget;
      if (choosesPlacement && legacyMode !== "standard")
        settings.remoteTargets ??= isRemoteTarget(legacyTarget) ? [legacyTarget] : [];
    }
    if (settings.mode !== "standard") continue;
    settings.mode = "auto";
    delete settings.isolateDelegates;
    settings.remoteTargets ??= [];
  }
}

export function projectPolicyKey(projectId: string) {
  return `execution-project-policy:${projectId}`;
}

export function readExecutionSettings(
  store: Preferences,
  projectId: string,
  conversationId: string,
  machines: ExecutionSnapshot["machines"],
  local?: ExecutionSnapshot["local"],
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
  if (
    !executionScopes.includes(request.scope) ||
    (request.scope !== "global" && !current.projectId) ||
    (request.scope === "space" &&
      (!current.spaceId || current.projectId === MACHINE_WORKSPACE_ID))
  )
    throw new Error("Invalid execution scope");
  for (const ownerField of ["spaceId", "projectId", "conversationId"] as const)
    if (request[ownerField] !== current[ownerField])
      throw new Error(`Execution settings target another ${ownerField}`);
  const supplied = checkExecutionSettings(request.settings);
  const { field } = request;
  if (request.useProjectPolicy === true || request.useSpacePolicy === true) {
    if (
      request.scope !== "project" ||
      (request.useProjectPolicy === true && request.useSpacePolicy === true) ||
      field !== undefined ||
      Object.keys(supplied).length
    )
      throw new Error("Invalid execution policy change");
    store.setPreference(
      projectPolicyKey(current.projectId),
      request.useSpacePolicy ? SPACE_AND_PROJECT_POLICY : PROJECT_ONLY_POLICY,
    );
    return;
  }
  if (field !== undefined && !Object.hasOwn(current.effective, field))
    throw new Error("Invalid execution field");
  const settings =
    field === undefined
      ? supplied
      : checkExecutionSettings({
          ...current[request.scope],
          [field]: supplied[field],
        });
  const registered = current.machines.filter((machine) => machine.kind !== "virtual");
  for (const listField of machineListFields)
    if (settings[listField]?.some((target) =>
      !registered.some((machine) => machine.id === target) &&
      !current[request.scope][listField]?.includes(target)
    )) throw new Error(`Invalid execution setting: ${listField}`);
  if (!canSelectTarget(settings, current, request.scope))
    throw new Error("Invalid execution setting: target");
  const { target, ...fields } = settings;
  store.setPreference(
    executionSettingsKey(request.scope, current),
    JSON.stringify({ ...fields, browserTarget: target ?? null }),
  );
}
