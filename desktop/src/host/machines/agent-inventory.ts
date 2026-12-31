import { z } from "zod";
import { parsePrintedAuthStatus } from "../../../../src/adapters/auth/native";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import {
  isNewerVersion,
  npmTag,
} from "../../../../src/adapters/updates/updates";
import type {
  MachineAgent,
  MachineAgentsReport,
  MachineRtk,
} from "../../contracts/machines";
import type { ReportStage } from "../execution/installations";
import { requestMachine } from "./channel";
import { machineProblem } from "./probe";
import {
  DIRECT_TASK_ENGINES,
  type AgentProgram,
  type MachineRequest,
  type RtkSetup,
} from "./requests";
import type { SshDestination } from "./ssh-password";

type DirectTaskEngine = (typeof DIRECT_TASK_ENGINES)[number];

export interface LocalUsage {
  engines: string[];
  usesRtk: boolean;
}

export interface InventoryServices {
  request: (
    address: SshDestination,
    request: MachineRequest,
  ) => Promise<unknown>;
  readPublishedVersion: (engine: DirectTaskEngine) => Promise<string | undefined>;
  isSameMachine?: () => boolean;
  readLocalUsage?: () => Promise<LocalUsage>;
}

export interface AgentSelection {
  engines: string[];
  installsRtk?: boolean;
}

const MAX_VERSION_LENGTH = 40;
const MAX_DETAIL_LENGTH = 600;
const MAX_STATUS_LENGTH = 16 * 1024;
export const hostInventoryServices: InventoryServices = {
  request: requestMachine,
  readPublishedVersion: async (engine) => {
    const { npmPackage } = agentManifest(engine);
    return npmPackage && npmTag(npmPackage);
  },
};
const version = z.string().max(MAX_VERSION_LENGTH).optional();
const inventoryReply = z.object({
  hasNpm: z.boolean(),
  rtk: z
    .object({
      installed: z.boolean(),
      version,
      configured: z.array(z.string()).optional(),
    })
    .optional(),
  agents: z.array(
    z.object({
      engine: z.string(),
      installed: z.boolean(),
      version,
      signIn: z
        .object({
          output: z.string().max(MAX_STATUS_LENGTH),
          diagnostics: z.string().max(MAX_STATUS_LENGTH),
          code: z.number().int(),
        })
        .optional(),
    }),
  ),
});
type Inventory = z.infer<typeof inventoryReply>;
const installationReply = z.object({
  installed: z.literal(true).optional(),
  version,
  previousVersion: version,
  problem: z.enum(["command", "timeout", "notFound"]).optional(),
  detail: z.string().max(MAX_DETAIL_LENGTH).optional(),
});
const rtkReply = z.object({
  installed: z.literal(true).optional(),
  unconfigured: z.array(z.string()).optional(),
  problem: z.string().optional(),
  detail: z.string().max(MAX_DETAIL_LENGTH).optional(),
});
const failureStatuses = {
  command: "installFailed",
  timeout: "installTimedOut",
  notFound: "agentNotFound",
} as const;

function agentProgram(engine: DirectTaskEngine): AgentProgram {
  const { binary, statusArgs, configDirectory } = agentManifest(engine);
  return { engine, binary, configDirectory, ...(statusArgs ? { statusArgs } : {}) };
}

function supportsRtk(engine: string) {
  return agentManifest(engine as DirectTaskEngine).rtkInitArgs.length > 0;
}

async function compareWithPublished(
  engine: DirectTaskEngine,
  installedVersion: string | undefined,
  services: InventoryServices,
): Promise<Pick<MachineAgent, "latest" | "hasCheckedLatest">> {
  if (!installedVersion) return {};
  const published = await services
    .readPublishedVersion(engine)
    .catch(() => undefined);
  const latest = published?.match(/\d+(?:\.\d+)+/)?.[0];
  if (!latest) return {};
  return isNewerVersion(latest, installedVersion)
    ? { latest, hasCheckedLatest: true }
    : { hasCheckedLatest: true };
}

function describeAccount(
  engine: DirectTaskEngine,
  signIn: Inventory["agents"][number]["signIn"],
): Pick<MachineAgent, "isSignedIn" | "account"> {
  const status = signIn && parsePrintedAuthStatus(engine, signIn);
  if (status?.authenticated === undefined) return {};
  return {
    isSignedIn: status.authenticated,
    ...(status.authenticated && status.identity ? { account: status.identity } : {}),
  };
}

async function describeAgent(
  engine: DirectTaskEngine,
  inventory: Inventory,
  usage: LocalUsage,
  services: InventoryServices,
): Promise<MachineAgent> {
  const found = inventory.agents.find((agent) => agent.engine === engine);
  if (!found) throw new Error("Incomplete agent inventory");
  const isConnectedHere = usage.engines.includes(engine) ? { isConnectedHere: true } : {};
  if (!found.installed) {
    const { install, installWithoutNpm } = agentManifest(engine);
    const requiresNpm = !!install?.startsWith("npm ") && !installWithoutNpm && !inventory.hasNpm;
    return { engine, installed: false, ...isConnectedHere, ...(requiresNpm ? { requiresNpm } : {}) };
  }
  return {
    engine,
    installed: true,
    ...isConnectedHere,
    ...(found.version ? { version: found.version } : {}),
    ...describeAccount(engine, found.signIn),
    ...(await compareWithPublished(engine, found.version, services)),
  };
}

function describeRtk(inventory: Inventory, usage: LocalUsage): MachineRtk {
  const { installed = false, version: installedVersion, configured = [] } = inventory.rtk ?? {};
  const pendingEngines = inventory.agents
    .filter((agent) => agent.installed && supportsRtk(agent.engine) && !configured.includes(agent.engine))
    .map((agent) => agent.engine);
  return {
    installed,
    ...(installedVersion ? { version: installedVersion } : {}),
    ...(usage.usesRtk ? { isUsedHere: true } : {}),
    ...(pendingEngines.length ? { pendingEngines } : {}),
  };
}

export function isAgentCurrent(report: MachineAgentsReport, engine?: string) {
  if (!engine) return true;
  return !!report.agents?.some(
    (agent) => agent.engine === engine && agent.installed && !agent.latest,
  );
}

export function isRtkReady(rtk?: MachineRtk) {
  return !!rtk?.installed && !rtk.pendingEngines?.length;
}

export async function inspectMachineAgents(
  address: SshDestination,
  services: InventoryServices = hostInventoryServices,
): Promise<MachineAgentsReport> {
  const readAt = Date.now();
  try {
    const reply = inventoryReply.safeParse(
      await services.request(address, {
        action: "agents",
        agents: DIRECT_TASK_ENGINES.map(agentProgram),
      }),
    );
    const hasEveryAgent =
      reply.success &&
      DIRECT_TASK_ENGINES.every((engine) =>
        reply.data.agents.some((agent) => agent.engine === engine),
      );
    if (!hasEveryAgent) return { status: "workerFailed" };
    const usage = (await services.readLocalUsage?.().catch(() => undefined)) ?? {
      engines: [],
      usesRtk: false,
    };
    const agents = await Promise.all(
      DIRECT_TASK_ENGINES.map((engine) =>
        describeAgent(engine, reply.data, usage, services),
      ),
    );
    return { status: "ready", agents, rtk: describeRtk(reply.data, usage), readAt };
  } catch (failure) {
    return machineProblem(failure);
  }
}

async function installAgent(
  address: SshDestination,
  engine: DirectTaskEngine,
  services: InventoryServices,
): Promise<MachineAgentsReport | undefined> {
  const { install, installWithoutNpm } = agentManifest(engine);
  if (!install) return { status: "installFailed", failedEngine: engine };
  const reply = installationReply.safeParse(
    await services.request(address, {
      action: "installAgent",
      agent: agentProgram(engine),
      install,
      ...(installWithoutNpm ? { installWithoutNpm } : {}),
    }),
  );
  if (!reply.success) return { status: "workerFailed", failedEngine: engine };
  const { installed, version: installedVersion, previousVersion, problem, detail } = reply.data;
  if (problem || !installed)
    return {
      status: failureStatuses[problem ?? "command"],
      failedEngine: engine,
      ...(detail ? { detail } : {}),
    };
  if (previousVersion !== undefined && previousVersion === (installedVersion ?? ""))
    return { status: "updateUnchanged", failedEngine: engine };
}

function rtkSetup(engine: DirectTaskEngine): RtkSetup {
  const { binary, configDirectory, rtkInitArgs } = agentManifest(engine);
  return { engine, binary, configDirectory, initArgs: rtkInitArgs };
}

async function installRtk(
  address: SshDestination,
  services: InventoryServices,
): Promise<MachineAgentsReport | undefined> {
  const reply = rtkReply.safeParse(
    await services.request(address, {
      action: "installRtk",
      setups: DIRECT_TASK_ENGINES.filter(supportsRtk).map(rtkSetup),
    }),
  );
  if (!reply.success) return { status: "workerFailed" };
  const { installed, detail, unconfigured = [] } = reply.data;
  if (!installed) return { status: "rtkFailed", ...(detail ? { detail } : {}) };
  if (unconfigured.length) return { status: "rtkFailed", failedEngine: unconfigured[0] };
}

async function installSelection(
  address: SshDestination,
  { engines: requested, installsRtk }: { engines: DirectTaskEngine[]; installsRtk: boolean },
  reportStage: ReportStage,
  services: InventoryServices,
): Promise<MachineAgentsReport | undefined> {
  for (const engine of requested) {
    if (services.isSameMachine?.() === false)
      return { status: "invalid", failedEngine: engine };
    reportStage({ stage: "agent", engine });
    const failure = await installAgent(address, engine, services).catch(
      (problem) => ({ ...machineProblem(problem), failedEngine: engine }),
    );
    if (failure) return failure;
  }
  if (!installsRtk) return;
  if (services.isSameMachine?.() === false) return { status: "invalid" };
  reportStage({ stage: "rtk" });
  return installRtk(address, services).catch(machineProblem);
}

export async function installMachineAgents(
  address: SshDestination,
  { engines, installsRtk = false }: AgentSelection,
  reportStage: ReportStage,
  services: InventoryServices = hostInventoryServices,
): Promise<MachineAgentsReport> {
  const requested = DIRECT_TASK_ENGINES.filter((engine) => engines.includes(engine));
  if (!requested.length && !installsRtk) return { status: "invalid" };
  const failure = await installSelection(address, { engines: requested, installsRtk }, reportStage, services);
  return failure ?? inspectMachineAgents(address, services);
}

export function chooseAgentsToPrepare(report: MachineAgentsReport): AgentSelection {
  const engines = (report.agents ?? [])
    .filter((agent) => agent.isConnectedHere && !agent.installed && !agent.requiresNpm)
    .map((agent) => agent.engine);
  const installsRtk = !!report.rtk?.isUsedHere && (!isRtkReady(report.rtk) || engines.some(supportsRtk));
  return { engines, installsRtk };
}
