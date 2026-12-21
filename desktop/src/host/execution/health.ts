import type {
  ExecutionSnapshot,
  MachineHealth,
} from "../../../../src/domain/execution-settings";
import type { MachineReport } from "../../contracts/machines";
import { inspectClient, probeSsh } from "../machines/probe";
import { readExecutorConfig } from "./podman";
import { savedSshDestination } from "../machines/profiles";
import { executionPolicy, listMachines, machineDirectory } from "./preferences";
import type { HostOptions } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";

type Machine = ExecutionSnapshot["machines"][number];
const ACTIVE_INTERVAL_MS = 15_000;
const PANEL_INTERVAL_MS = 30_000;
const IDLE_INTERVAL_MS = 120_000;
const MAX_BACKOFF_MS = 10 * 60_000;
const TIMER_JITTER_MS = 1_000;
const MAX_CONCURRENT_INSPECTIONS = 3;

interface Observation {
  health: MachineHealth;
  startedAt: number;
  consecutiveFailures: number;
}

const observations = new Map<string, Observation>();
const inFlight = new Map<string, Promise<void>>();
const slotWaiters: (() => void)[] = [];
let busySlots = 0;
const executionPanels = new WeakSet<HostOptions>();

export function setExecutionPanelOpen(window: HostOptions, isOpen: boolean) {
  if (isOpen) executionPanels.add(window);
  else executionPanels.delete(window);
}

export function isExecutionPanelOpen(window: HostOptions) {
  return executionPanels.has(window);
}

function delayAfter(intervalMs: number, consecutiveFailures: number) {
  return Math.min(MAX_BACKOFF_MS, intervalMs * 2 ** consecutiveFailures);
}

async function inspectMachine(machine: Machine): Promise<MachineHealth> {
  const directory = machineDirectory(machine.id);
  const start = Date.now();
  const timing = () => ({
    checkedAt: Date.now(),
    latencyMs: Date.now() - start,
  });
  try {
    const address = savedSshDestination(directory);
    if (!address) {
      const remote = await inspectClient(directory);
      return {
        ...remote,
        ...timing(),
        status: remote.executor ? "online" : "setup",
      };
    }
    const config = await readExecutorConfig(directory).catch(() => undefined);
    const { images, volumes, ...report } = await probeSsh(address, "probe", {
      images: [...new Set(Object.values(config?.images ?? {}))],
      volumes: [...new Set(Object.values(config?.accounts ?? {}))],
    });
    const available = Object.entries(config?.images ?? {})
      .filter(([engine, image]) => {
        const volume = config!.accounts?.[engine];
        return (
          report.runtimes.includes(config!.runtime) &&
          images?.includes(image) &&
          (volume ? volumes?.includes(volume) : !!config!.secrets[engine])
        );
      })
      .map(([engine]) => engine);
    return {
      ...report,
      ...timing(),
      engines: available,
      status: available.length ? "online" : "setup",
    };
  } catch {
    return { ...timing(), status: "offline" };
  }
}

function healthKey(machine: Machine) {
  return JSON.stringify([
    machine.id,
    machine.address,
    machine.installed,
    machine.accounts,
    machine.runtime,
  ]);
}

export function recordManualCheck(machine: Machine, report: MachineReport) {
  const { checkedAt } = report;
  if (checkedAt === undefined) return;
  const key = healthKey(machine);
  const previous = observations.get(key);
  if (previous && previous.health.checkedAt > checkedAt) return;
  if (report.status === "connected" && report.podman === false) {
    observations.set(key, {
      startedAt: checkedAt,
      consecutiveFailures: 0,
      health: {
        status: "setup",
        checkedAt,
        engines: [],
        latencyMs: report.latencyMs ?? 0,
        cpus: report.cpus,
        freeMiB: report.freeMiB,
        browser: report.browser,
      },
    });
    return;
  }
  if (report.status === "connected") {
    if (previous?.health.status === "offline") observations.delete(key);
    return;
  }
  observations.set(key, {
    startedAt: checkedAt,
    consecutiveFailures: 1,
    health: { status: "offline", latencyMs: 0, checkedAt },
  });
}

export function machineHealth(machine: Machine) {
  const observation = observations.get(healthKey(machine));
  if (!observation) return;
  const { health, startedAt, consecutiveFailures } = observation;
  const validForMs = 2 * delayAfter(IDLE_INTERVAL_MS, consecutiveFailures);
  if (Date.now() - startedAt < validForMs) return health;
}

async function withInspectionSlot<Result>(inspect: () => Promise<Result>) {
  while (busySlots >= MAX_CONCURRENT_INSPECTIONS)
    await new Promise<void>((resolve) => slotWaiters.push(resolve));
  busySlots++;
  try {
    return await inspect();
  } finally {
    busySlots--;
    slotWaiters.shift()?.();
  }
}

async function observeMachine(machine: Machine, key: string) {
  const startedAt = Date.now();
  const health = await inspectMachine(machine);
  const previousFailures = observations.get(key)?.consecutiveFailures ?? 0;
  observations.set(key, {
    health,
    startedAt,
    consecutiveFailures: health.status === "offline" ? previousFailures + 1 : 0,
  });
}

function refreshIfDue(
  core: DesktopSession,
  machine: Machine,
  intervalMs?: number,
) {
  const key = healthKey(machine);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const observation = observations.get(key);
  if (
    observation &&
    Date.now() - observation.startedAt <
      (intervalMs === undefined
        ? ACTIVE_INTERVAL_MS
        : delayAfter(intervalMs, observation.consecutiveFailures)) -
        TIMER_JITTER_MS
  )
    return;
  const check = withInspectionSlot(async () => {
    const policy = executionPolicy(core);
    if (
      core.closing ||
      !policy.remoteTargets.includes(machine.id) ||
      (machine.kind === "ssh" && (!policy.internet || !policy.credentials))
    )
      return;
    await observeMachine(machine, key);
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, check);
  return check;
}

export async function refreshHealth(
  core: DesktopSession,
  intervalMs?: number | ((machine: Machine) => number),
) {
  const policy = executionPolicy(core);
  if (!policy.remoteTargets.length) return "";
  const enabled = listMachines().filter(
    (machine) =>
      policy.remoteTargets.includes(machine.id) &&
      machine.kind !== "virtual" &&
      (machine.kind !== "ssh" || (policy.credentials && policy.internet)),
  );
  await Promise.all(
    enabled.map((machine) =>
      refreshIfDue(
        core,
        machine,
        typeof intervalMs === "function" ? intervalMs(machine) : intervalMs,
      ),
    ),
  );
  return enabled.map((machine) => machineHealth(machine)?.checkedAt).join();
}

export function monitorInterval(
  core: DesktopSession,
  machine: Machine,
  panelOpen: boolean,
) {
  const isExecuting =
    (core.main.busy && core.main.machineName === machine.name) ||
    [...core.taskList.active.values()].some(
      (task) => task.executionTarget === machine.id && task.state === "running",
    );
  if (isExecuting) return ACTIVE_INTERVAL_MS;
  return panelOpen ? PANEL_INTERVAL_MS : IDLE_INTERVAL_MS;
}

const monitors = new Set<() => void>();
let monitorTimer: ReturnType<typeof setInterval> | undefined;

export function monitorHealth(core: DesktopSession, panelOpen = () => false) {
  let stopped = false;
  let notifiedChecks = "";
  const refresh = async () => {
    if (stopped || core.closing) return;
    const checks = await refreshHealth(core, (machine) =>
      monitorInterval(core, machine, panelOpen()),
    );
    if (stopped || core.closing || checks === notifiedChecks) return;
    notifiedChecks = checks;
    core.notify();
  };
  const poll = () => void refresh().catch(() => {});
  monitors.add(poll);
  if (!monitorTimer) {
    monitorTimer = setInterval(() => {
      for (const monitor of monitors) monitor();
    }, ACTIVE_INTERVAL_MS);
    monitorTimer.unref();
  }
  poll();
  return () => {
    stopped = true;
    monitors.delete(poll);
    if (!monitors.size) {
      clearInterval(monitorTimer);
      monitorTimer = undefined;
    }
  };
}
