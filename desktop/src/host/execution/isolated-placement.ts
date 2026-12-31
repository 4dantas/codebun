import { approvedRecipe } from "../../../../src/adapters/workspace/project-recipe";
import type { AgentConnections } from "../../../../src/application/agent-connections";
import { readSentAttachments } from "../../../../src/application/sent-attachments";
import type { ExecutionSnapshot } from "../../../../src/domain/execution-settings";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import type {
  EngineId,
  NativeSession,
  SessionOptions,
  Task,
  UsageTotals,
} from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import { refreshHealth } from "./health";
import {
  createIsolatedSession,
  type Dispatcher,
  type IsolatedSession,
} from "./isolated-session";
import { eligibleRemotes, freeRemotes } from "./placement";
import { listMachines } from "./preferences";
import { ExecutorSetupError } from "./podman";
import { projectDigest } from "./recovery";
import {
  reserveFreeRemote,
  selectPrincipalRemote,
  slotHolders,
  type Policy,
} from "./remote-slots";

export interface ExecutionHost {
  core: DesktopSession;
  plugins: AgentConnections;
  dispatch: Dispatcher;
  machines: () => ExecutionSnapshot["machines"];
}

export interface ExecutionRequest {
  engine: EngineId;
  options: SessionOptions;
  policy: Policy;
  key: string;
  task?: Task;
}

interface Placement {
  host: ExecutionHost;
  request: ExecutionRequest;
  currentTask?: Task;
  target: string;
}

type EventSink = Parameters<
  NonNullable<
    ReturnType<NonNullable<AgentConnections["execution"]>>["open"]
  >
>[1];

export async function openIsolatedExecution(
  host: ExecutionHost,
  request: ExecutionRequest,
  sink: EventSink,
): Promise<NativeSession> {
  const { core, machines } = host;
  const { options, task } = request;
  const sshDirectory = task?.sshDirectory;
  if (!sshDirectory && machines === listMachines) await refreshHealth(core);
  const candidates = remoteCandidates(host, request);
  const selected = task?.executionTarget;
  const currentTask = core.actors.get(options.actorId)?.task;
  if (currentTask?.requirements && !sshDirectory)
    requireCapableMachine(host, request, currentTask, candidates);
  const target = await chooseTarget(host, request, candidates, currentTask);
  if (!target) {
    if (currentTask) currentTask.infrastructureFailure = true;
    throw new ExecutorSetupError(t("execution.remoteRequired"));
  }
  const placement = { host, request, currentTask, target };
  announceTarget(placement, selected);
  return createIsolatedSession(isolatedSession(placement, sink), host.dispatch);
}

function remoteCandidates(
  { machines }: ExecutionHost,
  { engine, policy, task }: ExecutionRequest,
) {
  if (!task?.sshDirectory)
    return eligibleRemotes(policy, machines(), engine, task?.requirements);
  return machines()
    .filter(
      (machine) =>
        machine.kind === "ssh" &&
        policy.remoteTargets.includes(machine.id) &&
        policy.internet &&
        policy.credentials,
    )
    .map((machine) => machine.id);
}

function requireCapableMachine(
  { machines }: ExecutionHost,
  { engine, policy }: ExecutionRequest,
  currentTask: Task,
  candidates: string[],
) {
  const required = currentTask.requestedMachineId;
  const allows = (targets: string[]) =>
    required ? targets.includes(required) : targets.length > 0;
  if (allows(candidates)) return;
  if (!allows(eligibleRemotes(policy, machines(), engine))) return;
  currentTask.infrastructureFailure = true;
  throw new ExecutorSetupError(t("execution.requirementsUnmet"));
}

function requireSamePolicy(
  { plugins }: ExecutionHost,
  { engine, options, key }: ExecutionRequest,
) {
  if (plugins.execution?.(engine, options).key !== key)
    throw new Error(t("core.executionChanged"));
}

async function chooseTarget(
  host: ExecutionHost,
  request: ExecutionRequest,
  candidates: string[],
  currentTask?: Task,
) {
  const { core, machines } = host;
  const { engine, options, policy, task } = request;
  if (task?.sshDirectory)
    return candidates.find((candidate) => candidate === task.executionTarget);
  if (currentTask)
    return reserveFreeRemote({
      core,
      task: currentTask,
      policy,
      machines,
      checkPolicy: () => requireSamePolicy(host, request),
    });
  const principal = { id: options.actorId, engine, isolated: true };
  return selectPrincipalRemote(
    candidates,
    freeRemotes(principal, policy, machines(), slotHolders(core)),
  );
}

function announceTarget(
  { host, request, currentTask, target }: Placement,
  selected?: string,
) {
  const { core, machines } = host;
  const machineName = () =>
    machines().find((machine) => machine.id === target)?.name;
  if (request.options.actorId === core.main.id) {
    core.main.machineName = machineName() ?? target;
    core.notify();
  }
  if (!currentTask) return;
  currentTask.executionTarget = target;
  currentTask.machineName = machineName();
  if (request.task?.sshDirectory) currentTask.placementReason = "ssh";
  else if (selected && selected !== target)
    currentTask.placementReason = "rerouted";
  core.saveTask(currentTask);
}

function isolatedSession(
  placement: Placement,
  sink: EventSink,
): IsolatedSession {
  const { host, request, target } = placement;
  const { core } = host;
  const { engine, options, policy, task } = request;
  return {
    engine,
    usage: (usage: UsageTotals) =>
      sink.emit({ type: "usage", usage: { ...usage, source: "measured" } }),
    options,
    principal:
      options.actorId === core.main.id && !options.readOnly ? core : undefined,
    sshDirectory: task?.sshDirectory,
    receipt: (files) => recordReceipt(placement, files),
    policy: { ...policy, target },
    recipe: () => approvedRecipe(core.store, options.originCwd ?? options.cwd),
    report: (bytes, omitted, checks) =>
      reportTransfer(placement, { bytes, omitted, checks }),
    checkPolicy: () => requireSamePolicy(host, request),
    taskContext: () => {
      const actor = core.actors.get(options.actorId);
      return actor?.task ? core.context(actor) : "";
    },
    attachments: () => readSentAttachments(core.store, core.conversation.id),
    reportSetupFailure: (failure) => reportSetupFailure(placement, failure),
    watch: () =>
      policy.live
        ? core.taskBrowsers?.watchIsolated?.(options.actorId, target)
        : undefined,
  };
}

function recordReceipt(
  { host, currentTask, target }: Placement,
  files: Record<string, string>,
) {
  const machine = host.machines().find((machine) => machine.id === target);
  if (machine?.kind !== "ssh" && !machine?.health?.recovery) return;
  const receipt = crypto.randomUUID();
  if (currentTask) {
    currentTask.recoveryId = receipt;
    currentTask.recoveryTarget = machine.address ?? machine.id;
    currentTask.recoveryDigest = projectDigest(files);
    host.core.saveTask(currentTask);
  }
  return receipt;
}

function reportTransfer(
  { host, request }: Placement,
  transfer: {
    bytes: number | undefined;
    omitted: string[];
    checks?: import("./job").ExecutionReply["checks"];
  },
) {
  const { core } = host;
  const { bytes, omitted, checks } = transfer;
  if (omitted.length)
    core.log(
      core.main,
      t("execution.omitted", {
        count: omitted.length,
        paths: omitted.slice(0, 4).join(", "),
      }),
      "system",
      request.engine,
    );
  const current = core.actors.get(request.options.actorId)?.task;
  if (!current) return;
  if (bytes !== undefined)
    current.transferBytes = (current.transferBytes ?? 0) + bytes;
  if (checks) current.remoteChecks = checks;
  core.saveTask(current);
}

function reportSetupFailure(
  { host, request, currentTask }: Placement,
  failure: unknown,
) {
  const { core, plugins } = host;
  const { engine, options, key } = request;
  const isSetupFailure = failure instanceof ExecutorSetupError;
  if (currentTask && (isSetupFailure || failure instanceof OutcomeUnknownError))
    currentTask.infrastructureFailure = true;
  if (
    failure instanceof ExecutorSetupError &&
    options.actorId !== core.main.id &&
    plugins.execution?.(engine, options).key === key
  )
    core.log(
      core.main,
      `[codebun:executor:delegate] ${failure.message}`,
      "system",
      engine,
    );
}
