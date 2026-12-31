import {
  checkExecutionSettings,
  isRemoteTarget,
  type ExecutionSettings,
  type ExecutionSnapshot,
  type StoredExecutionLevel,
} from "../domain/execution-settings";
import type { Preferences } from "../ports/persistence";

export const PROJECT_ONLY_POLICY = "1";
export const SPACE_AND_PROJECT_POLICY = "space";

export type ExecutionOwners = Pick<
  ExecutionSnapshot,
  "spaceId" | "projectId" | "conversationId"
>;

export function executionSettingsKey(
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

export type StoredLevel = { settings: ExecutionSettings; hasLegacyTarget: boolean };

export function readLevel(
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

export function adoptLegacyTargets(levels: StoredLevel[]) {
  const inherited: LegacyPlacement = { mode: "standard" };
  for (const { settings, hasLegacyTarget } of levels) {
    if (hasLegacyTarget) adoptRemoteTargets(settings, inherited);
    if (settings.mode !== "standard") continue;
    settings.mode = "auto";
    delete settings.isolateDelegates;
    settings.remoteTargets ??= [];
  }
}

type LegacyPlacement = { mode: ExecutionSettings["mode"]; target?: string };

function adoptRemoteTargets(settings: ExecutionSettings, inherited: LegacyPlacement) {
  const choosesPlacement = settings.mode !== undefined || settings.target !== undefined;
  if (inherited.mode !== "isolated") inherited.mode = settings.mode ?? inherited.mode;
  inherited.target = settings.target ?? inherited.target;
  if (choosesPlacement && inherited.mode !== "standard")
    settings.remoteTargets ??= isRemoteTarget(inherited.target) ? [inherited.target] : [];
}

export function projectPolicyKey(projectId: string) {
  return `execution-project-policy:${projectId}`;
}
