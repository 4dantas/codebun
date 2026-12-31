import { providerEngine } from "../../../../src/domain/types";
import { machineHealth, refreshHealth } from "./health";
import {
  approveRecipe,
  previewRecipe,
} from "../../../../src/adapters/workspace/project-recipe";
import { activeRoot } from "../../../../src/domain/workspace";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  readExecutionSettings,
  saveExecutionSettings,
} from "../../../../src/application/execution-settings";
import type {
  EnvironmentSummary,
  ExecutionSnapshot,
  ExecutionUpdate,
} from "../../../../src/domain/execution-settings";
import { isThisComputer } from "../../contracts/local-executor";
import type { Coordinator } from "../../../../src/application/coordinator";
import type { DesktopSession } from "../ports/session-port";
import { BrowserPage } from "../live/browser-page";
import { LiveChrome } from "../live/chrome";
import { openConfiguredBrowser } from "../live/remote-browser";
import { t } from "../../../../src/i18n/core";
import { environmentInstallations } from "./installations";
import { readAgentInventory } from "../machines/agent-inventory-records";
import { estimateTaskResources } from "./executor-capacity";
import { eligibleRemotes } from "./placement";
import { CONFIG_FILE, validateExecutorConfig } from "./podman";
import {
  isVirtualMachine,
  readMachineProfile,
  savedSshDestination,
} from "../machines/profiles";
import { openSshBrowser } from "../machines/browser";

export const configurationRoot = join(homedir(), ".config", "codebun");
const pairedBrowser = "live-browser";
const machineId = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const reservedNames = new Set(["auto", "local", pairedBrowser]);

export function machineDirectory(target: string, root = configurationRoot) {
  if (target === pairedBrowser) return join(root, pairedBrowser);
  if (!isMachineName(target))
    throw new Error("Invalid execution target");
  return join(root, "machines", target);
}

export function resolveVirtualDirectory(
  target?: string,
  root = configurationRoot,
) {
  if (!target || isThisComputer(target)) return undefined;
  try {
    const directory = machineDirectory(target, root);
    return isVirtualMachine(directory) ? directory : undefined;
  } catch {
    return undefined;
  }
}

export function localExecutorDirectory(
  target?: string,
  root = configurationRoot,
) {
  if (target === undefined || isThisComputer(target)) return root;
  const directory = resolveVirtualDirectory(target, root);
  if (!directory) throw new Error(t("execution.targetChanged"));
  return directory;
}

export function readEnvironmentSummary(
  directory: string,
): EnvironmentSummary | undefined {
  const path = join(directory, CONFIG_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const config = validateExecutorConfig(
      JSON.parse(readFileSync(path, "utf8")),
      path,
    );
    const installed = Object.keys(config.images);
    const accounts = installed.filter(
      (engine) =>
        Boolean(config.accounts?.[engine]) || Boolean(config.secrets[engine]),
    );
    return {
      configured: installed.length > 0,
      installed,
      accounts,
      runtime: config.runtime,
    };
  } catch {
    return { configured: false, installed: [], accounts: [] };
  }
}

export function listMachines(root = configurationRoot) {
  const machines: ExecutionSnapshot["machines"] = [];
  if (existsSync(join(root, pairedBrowser, "worker")))
    machines.push({ id: pairedBrowser, name: pairedBrowser });
  const directory = join(root, "machines");
  if (!existsSync(directory)) return machines;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isMachineName(entry.name)) continue;
    const machine = readListedMachine(directory, entry.name);
    if (machine) machines.push(machine);
  }
  if (root === configurationRoot) machines.forEach(attachObservedState);
  return machines;
}

function isMachineName(id: string) {
  return machineId.test(id) && !reservedNames.has(id);
}

function readListedMachine(
  directory: string,
  id: string,
): ExecutionSnapshot["machines"][number] | undefined {
  try {
    const path = join(directory, id);
    const profile = readMachineProfile(path);
    const summary = readEnvironmentSummary(path);
    if (profile) return { id, ...profile, ...summary };
    if (existsSync(join(path, "worker")))
      return { id, name: id, ...summary };
  } catch {
    return undefined;
  }
}

function attachObservedState(machine: ExecutionSnapshot["machines"][number]) {
  const health = machineHealth(machine);
  if (health) machine.health = health;
  const agentInventory = readAgentInventory(machine.id);
  if (agentInventory) machine.agentInventory = agentInventory;
}

export function executionPolicy(core: Pick<Coordinator, "store" | "conversation">) {
  const { store, conversation } = core;
  return readExecutionSettings(
    store,
    conversation.workspace.id,
    conversation.id,
    { machines: [] },
  ).effective;
}

export function localExecutorLimits(core: DesktopSession) {
  return estimateTaskResources(executionPolicy(core));
}

export function executionSnapshot(
  core: DesktopSession,
): ExecutionSnapshot | undefined {
  try {
    const { store, conversation } = core;
    const machines = listMachines();
    const settings = readExecutionSettings(
      store,
      conversation.workspace.id,
      conversation.id,
      { machines, local: readEnvironmentSummary(configurationRoot) },
    );
    return {
      ...settings,
      recipe: previewRecipe(store, activeRoot(conversation.workspace).path),
      principalEngine:providerEngine(core.main.engine),
      readyTargets: eligibleRemotes(
        settings.effective,
        machines,
        core.main.engine,
      ),
      installations: environmentInstallations(),
    };
  } catch {
    return undefined;
  }
}

function isForOpenProject(
  request: ExecutionUpdate,
  current: ExecutionSnapshot,
) {
  return (
    request.scope === "project" &&
    request.conversationId === current.conversationId &&
    request.projectId === current.projectId
  );
}

export function updateExecutionSettings(
  core: DesktopSession,
  request: ExecutionUpdate,
) {
  const current = executionSnapshot(core);
  if (!current) throw new Error("Invalid execution configuration");
  if (request.recipeApproval !== undefined) {
    const isBusy = core.main.busy || core.taskList.active.size;
    if (!isForOpenProject(request, current) || isBusy)
      throw new Error(t("execution.targetChanged"));
    approveRecipe(
      core.store,
      activeRoot(core.conversation.workspace).path,
      request.recipeApproval,
    );
  } else saveExecutionSettings(core.store, current, request);
  core.notify();
  if (executionPolicy(core).remoteTargets.length)
    void refreshHealth(core)
      .then(() => {
        if (!core.closing) core.notify();
      })
      .catch(() => {});
}

function canBrowseLive({
  live,
  mode,
  isolateDelegates,
}: ReturnType<typeof executionPolicy>) {
  const isolatesWork =
    mode === "isolated" || (mode === "auto" && isolateDelegates);
  return live && !isolatesWork;
}

export function browserPolicyKey(core: DesktopSession) {
  try {
    const settings = executionPolicy(core);
    return canBrowseLive(settings) ? settings.target : undefined;
  } catch {
    return undefined;
  }
}

export async function openTaskBrowser(core: DesktopSession) {
  const target = browserPolicyKey(core);
  if (!target) throw new Error("Live browser disabled by execution settings");
  if (target === "local") return new BrowserPage(await LiveChrome.launch());
  if (target === "auto") return openConfiguredBrowser();
  const directory = machineDirectory(target);
  if (isVirtualMachine(directory))
    return new BrowserPage(await LiveChrome.launch());
  const address = savedSshDestination(directory);
  return address
    ? openSshBrowser(address)
    : openConfiguredBrowser(directory, true);
}
