export const executionScopes = ["global", "space", "project"] as const;
const storedLevels = [...executionScopes, "conversation"] as const;
export type StoredExecutionLevel = (typeof storedLevels)[number];
export type ExecutionScope = (typeof executionScopes)[number];

const executionModes = ["standard", "auto", "isolated"] as const;
type ExecutionMode = (typeof executionModes)[number];

export type ExecutionSettings = {
  mode?: ExecutionMode;
  target?: string;
  remoteTargets?: string[];
  onDemandTargets?: string[];
  isolateDelegates?: boolean;
  cpu?: number;
  memoryMiB?: number;
  diskGiB?: number;
  internet?: boolean;
  lan?: boolean;
  live?: boolean;
  credentials?: boolean;
};

export type TaskResourceLimits = {
  cpu: number | null;
  memoryMiB: number | null;
  diskGiB: number | null;
};

type EffectiveExecutionSettings = Omit<
  Required<ExecutionSettings>,
  keyof TaskResourceLimits
> & TaskResourceLimits;

export interface MachineHealth {
  status: "online" | "offline" | "setup";
  checkedAt: number;
  latencyMs: number;
  cpus?: number;
  freeMiB?: number;
  freeDiskMiB?: number;
  load?: number;
  architecture?: string;
  tools?: string[];
  browser?: boolean;
  engines?: string[];
  recovery?: boolean;
}

export interface TaskRequirements {
  mcp?: boolean;
  tests?: boolean;
  tools?: string[];
  browser?: boolean;
}

export type EnvironmentSummary = {
  health?: MachineHealth;
  configured: boolean;
  installed: string[];
  accounts: string[];
  runtime?: "krun" | "crun";
};

export interface MachineAgent {
  engine: string;
  installed: boolean;
  version?: string;
  latest?: string;
  hasCheckedLatest?: boolean;
  requiresNpm?: boolean;
  isSignedIn?: boolean;
  account?: string;
  isConnectedHere?: boolean;
}

export interface MachineRtk {
  installed: boolean;
  version?: string;
  isUsedHere?: boolean;
  pendingEngines?: string[];
}

export interface MachineAgentInventory {
  agents: MachineAgent[];
  rtk?: MachineRtk;
  checkedAt: number;
}

export type InstallationStage = {
  stage: "podman" | "image" | "test" | "agent" | "rtk";
  engine?: string;
};

export type EnvironmentInstallation = InstallationStage & {
  target: string;
  engines: string[];
  failure?: { status: string; failedEngine?: string; detail?: string };
};

export type ExecutionSnapshot = {
  recipe?: import("./project-recipe").RecipePreview;
  global: ExecutionSettings;
  space: ExecutionSettings;
  ignoresSpaceRules?: boolean;
  project: ExecutionSettings;
  conversation: ExecutionSettings;
  effective: EffectiveExecutionSettings;
  local?: EnvironmentSummary;
  machines: ({
    id: string;
    name: string;
    kind?: "virtual" | "ssh" | "tls";
    address?: string;
    agentInventory?: MachineAgentInventory;
  } & Partial<EnvironmentSummary>)[];
  installations?: EnvironmentInstallation[];
  principalEngine?: string;
  readyTargets?: string[];
  spaceId: string;
  projectId: string;
  conversationId: string;
};

export type ExecutionUpdate = {
  recipeApproval?: string;
  scope: ExecutionScope;
  spaceId: string;
  projectId: string;
  conversationId: string;
  useProjectPolicy?: boolean;
  useSpacePolicy?: boolean;
  field?: keyof ExecutionSettings;
  settings: ExecutionSettings;
};

export type ExecutionLayers = Pick<ExecutionSnapshot, StoredExecutionLevel>;

export const defaultExecutionSettings: Readonly<EffectiveExecutionSettings> = {
  mode: "auto",
  remoteTargets: [],
  onDemandTargets: [],
  target: "auto",
  isolateDelegates: false,
  cpu: null,
  memoryMiB: null,
  diskGiB: null,
  internet: true,
  lan: false,
  live: true,
  credentials: false,
};

const isIntegerBetween =
  (minimum: number, maximum: number) => (value: unknown) =>
    Number.isInteger(value) &&
    (value as number) >= minimum &&
    (value as number) <= maximum;
const isBoolean = (value: unknown) => typeof value === "boolean";

export function isRemoteDirectory(directory: unknown): directory is string {
  return (
    typeof directory === "string" &&
    directory.startsWith("/") &&
    !/[\u0000-\u001f\u007f]/.test(directory) &&
    directory
      .slice(1)
      .split("/")
      .every((part) => part && part !== "." && part !== "..")
  );
}

export function isRemoteTarget(target: unknown): target is string {
  return (
    typeof target === "string" &&
    target !== "auto" &&
    target !== "local" &&
    /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(target)
  );
}

const isTargetList = (targets: unknown) =>
  Array.isArray(targets) &&
  targets.every(isRemoteTarget) &&
  new Set(targets).size === targets.length;

export const machineListFields = ["remoteTargets", "onDemandTargets"] as const;

export function listAutomaticTargets({
  mode,
  remoteTargets,
  onDemandTargets,
}: Pick<Required<ExecutionSettings>, "mode" | "remoteTargets" | "onDemandTargets">) {
  if (mode === "isolated") return remoteTargets;
  return remoteTargets.filter((target) => !onDemandTargets.includes(target));
}

const isValidExecutionField: Record<
  keyof ExecutionSettings,
  (value: unknown) => boolean
> = {
  remoteTargets: isTargetList,
  onDemandTargets: isTargetList,
  mode: (value) => executionModes.includes(value as ExecutionMode),
  target: (value) =>
    value === "auto" || value === "local" || isRemoteTarget(value),
  cpu: isIntegerBetween(1, 32),
  memoryMiB: isIntegerBetween(512, 65536),
  diskGiB: isIntegerBetween(1, 512),
  isolateDelegates: isBoolean,
  internet: isBoolean,
  lan: isBoolean,
  live: isBoolean,
  credentials: isBoolean,
};

export function checkExecutionSettings(candidate: unknown): ExecutionSettings {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
    throw new Error("Invalid execution settings");
  const definedEntries = Object.entries(candidate).filter(
    ([, value]) => value !== undefined,
  );
  for (const [field, value] of definedEntries)
    if (
      !Object.hasOwn(isValidExecutionField, field) ||
      !isValidExecutionField[field as keyof ExecutionSettings](value)
    )
      throw new Error(`Invalid execution setting: ${field}`);
  return Object.fromEntries(definedEntries) as ExecutionSettings;
}

export function resolveExecutionSettings(
  layers: ExecutionLayers,
): EffectiveExecutionSettings {
  const explicitValues = <Field extends keyof ExecutionSettings>(
    field: Field,
  ) =>
    storedLevels
      .map((scope) => layers[scope][field])
      .filter(
        (value) => value !== undefined,
      ) as Required<ExecutionSettings>[Field][];
  const mostSpecificUnlessLocked = <
    Field extends Exclude<keyof ExecutionSettings, keyof TaskResourceLimits>,
  >(
    field: Field,
    lockingValue?: Required<ExecutionSettings>[Field],
  ) => {
    const values = explicitValues(field);
    if (lockingValue !== undefined && values.includes(lockingValue))
      return lockingValue;
    return values.at(-1) ?? defaultExecutionSettings[field];
  };
  const tightestLimit = (field: keyof TaskResourceLimits) => {
    const ceilings = explicitValues(field);
    return ceilings.length
      ? Math.min(...ceilings)
      : defaultExecutionSettings[field];
  };
  return {
    mode: mostSpecificUnlessLocked("mode", "isolated"),
    remoteTargets: mostSpecificUnlessLocked("remoteTargets"),
    onDemandTargets: mostSpecificUnlessLocked("onDemandTargets"),
    target: mostSpecificUnlessLocked("target"),
    isolateDelegates: mostSpecificUnlessLocked("isolateDelegates", true),
    cpu: tightestLimit("cpu"),
    memoryMiB: tightestLimit("memoryMiB"),
    diskGiB: tightestLimit("diskGiB"),
    internet: mostSpecificUnlessLocked("internet", false),
    lan: mostSpecificUnlessLocked("lan", false),
    live: mostSpecificUnlessLocked("live", false),
    credentials: mostSpecificUnlessLocked("credentials", false),
  };
}
