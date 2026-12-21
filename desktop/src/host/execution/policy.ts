import { projectDigest } from "./recovery";
import { coordinateRemote, remoteAction } from "./principal";
import { approvedRecipe } from "../../../../src/adapters/workspace/project-recipe";
import { checkKind } from "../../../../src/domain/models/outcomes";
import { t } from "../../../../src/i18n/core";
import type { AgentConnections } from "../../../../src/application/agent-connections";
import type { ExecutionSnapshot } from "../../../../src/domain/execution-settings";
import {
  OutcomeUnknownError,
  providerEngine,
} from "../../../../src/domain/types";
import type {
  EngineId,
  NativeSession,
  SessionOptions,
  Task,
  TurnResult,
} from "../../../../src/domain/types";
import type { DesktopSession } from "../ports/session-port";
import { refreshHealth } from "./health";
import {
  eligibleRemotes,
  reachableRemotes,
  freeRemotes,
  hasExecutionSlot,
  selectDelegateTarget,
  type SlotHolder,
} from "./placement";
import { executionPolicy, listMachines } from "./preferences";
import { readSentAttachments } from "../../../../src/application/sent-attachments";
import {
  addAttachments,
  applyIsolatedPatch,
  snapshotFiles,
  inspectSnapshot,
  type ProjectSnapshot,
} from "./project";
import { ExecutorSetupError } from "./podman";
import { dispatchDirectoryTask } from "../machines/directory-task";
import { dispatchRemoteJob } from "./transport";

type Policy = ExecutionSnapshot["effective"];
type Dispatcher = typeof dispatchRemoteJob;

export function attachExecutionPolicy(
  core: DesktopSession,
  plugins: AgentConnections,
  dispatch: Dispatcher = dispatchRemoteJob,
  machines: () => ExecutionSnapshot["machines"] = listMachines,
) {
  core.supportsRemote = (engine, machineId) => {
    const policy = executionPolicy(core);
    const directed = { engine, requestedMachineId: machineId };
    const reachable = reachableRemotes(directed, policy, machines());
    return machineId ? reachable.includes(machineId) : reachable.length > 0;
  };
  core.canStartTask = (task) => {
    const policy = executionPolicy(core);
    return (
      !policy.remoteTargets.length ||
      hasExecutionSlot(task, policy, machines(), slotHolders(core))
    );
  };
  core.delegateTarget = (task) => {
    const policy = executionPolicy(core);
    if (!policy.remoteTargets.length && !task.requirements) return;
    const inventory = machines();
    const target = selectDelegateTarget(
      task,
      policy,
      inventory,
      slotHolders(core),
    );
    task.placementReason = task.isolated
      ? "isolated"
      : task.review
        ? "review"
        : "capacity";
    task.machineName = inventory.find((machine) => machine.id === target)?.name;
    return target;
  };
  core.executionMode = (role) => {
    const { mode, isolateDelegates, remoteTargets } = executionPolicy(core);
    if (mode !== "isolated" && !remoteTargets.length && !isolateDelegates)
      return "standard";
    return role === "delegate" && mode === "auto" && isolateDelegates
      ? "isolated"
      : mode;
  };
  plugins.execution = (engine, options) => {
    const policy = executionPolicy(core);
    const task = core.taskList.get(options.actorId);
    const isolated = policy.mode === "isolated" || task?.isolated;
    const key = JSON.stringify([
      core.conversation.workspace.id,
      core.conversation.id,
      policy,
      !!isolated,
    ]);
    if (!isolated) {
      if (options.actorId === core.main.id) core.main.machineName = undefined;
      return { key };
    }
    return {
      key,
      open: async (_selected, sink) => {
        const sshDirectory = task?.sshDirectory;
        if (!sshDirectory && machines === listMachines)
          await refreshHealth(core);
        const candidates = sshDirectory
          ? machines()
              .filter(
                (machine) =>
                  machine.kind === "ssh" &&
                  policy.remoteTargets.includes(machine.id) &&
                  policy.internet &&
                  policy.credentials,
              )
              .map((machine) => machine.id)
          : eligibleRemotes(policy, machines(), engine, task?.requirements);
        const selected = task?.executionTarget;
        const currentTask = core.actors.get(options.actorId)?.task;
        if (currentTask?.requirements && !sshDirectory) {
          const required = currentTask.requestedMachineId;
          const allowed = (targets:string[]) => required ? targets.includes(required) : targets.length>0;
          if(!allowed(candidates) && allowed(eligibleRemotes(policy,machines(),engine))) {
            currentTask.infrastructureFailure = true;
            throw new ExecutorSetupError(t("execution.requirementsUnmet"));
          }
        }
        const checkPolicy = () => {
          if (plugins.execution?.(engine, options).key !== key)
            throw new Error(t("core.executionChanged"));
        };
        const target = sshDirectory
          ? candidates.find((candidate) => candidate === selected)
          : currentTask
            ? await reserveFreeRemote({
                core,
                task: currentTask,
                policy,
                machines,
                checkPolicy,
              })
            : selectPrincipalRemote(
                candidates,
                freeRemotes(
                  { id: options.actorId, engine, isolated: true },
                  policy,
                  machines(),
                  slotHolders(core),
                ),
              );
        if (!target) {
          if (currentTask) currentTask.infrastructureFailure = true;
          throw new ExecutorSetupError(t("execution.remoteRequired"));
        }
        if (options.actorId === core.main.id) {
          core.main.machineName =
            machines().find((machine) => machine.id === target)?.name ?? target;
          core.notify();
        }
        if (currentTask) {
          currentTask.executionTarget = target;
          currentTask.machineName = machines().find(
            (machine) => machine.id === target,
          )?.name;
          if (sshDirectory) currentTask.placementReason = "ssh";
          else if (selected && selected !== target)
            currentTask.placementReason = "rerouted";
          core.saveTask(currentTask);
        }
        const taskContext = () => {
          const actor = core.actors.get(options.actorId);
          return actor?.task ? core.context(actor) : "";
        };
        const reportSetupFailure = (failure: unknown) => {
          if (
            currentTask &&
            (failure instanceof ExecutorSetupError ||
              failure instanceof OutcomeUnknownError)
          )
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
        };
        return createIsolatedSession(
          {
            engine,
            usage: (usage) =>
              sink.emit({
                type: "usage",
                usage: { ...usage, source: "measured" },
              }),
            options,
            principal:
              options.actorId === core.main.id && !options.readOnly
                ? core
                : undefined,
            sshDirectory,
            receipt: (files) => {
              const machine = machines().find(
                (machine) => machine.id === target,
              );
              if (machine?.kind !== "ssh" && !machine?.health?.recovery) return;
              const receipt = crypto.randomUUID();
              if (currentTask) {
                currentTask.recoveryId = receipt;
                currentTask.recoveryTarget = machine.address ?? machine.id;
                currentTask.recoveryDigest = projectDigest(files);
                core.saveTask(currentTask);
              }
              return receipt;
            },
            policy: { ...policy, target },
            recipe: () =>
              approvedRecipe(core.store, options.originCwd ?? options.cwd),
            report: (bytes, omitted, checks) => {
              if (omitted.length)
                core.log(
                  core.main,
                  t("execution.omitted", {
                    count: omitted.length,
                    paths: omitted.slice(0, 4).join(", "),
                  }),
                  "system",
                  engine,
                );
              const current = core.actors.get(options.actorId)?.task;
              if (!current) return;
              if (bytes !== undefined)
                current.transferBytes = (current.transferBytes ?? 0) + bytes;
              if (checks) current.remoteChecks = checks;
              core.saveTask(current);
            },
            checkPolicy,
            taskContext,
            attachments: () =>
              readSentAttachments(core.store, core.conversation.id),
            reportSetupFailure,
            watch: () =>
              policy.live
                ? core.taskBrowsers?.watchIsolated?.(options.actorId, target)
                : undefined,
          },
          dispatch,
        );
      },
    };
  };
}

const principalTargets = new WeakMap<DesktopSession, string>();

async function holdPrincipalSlot<Reply>(
  core: DesktopSession,
  target: string,
  dispatchPrincipalJob: () => Promise<Reply>,
) {
  principalTargets.set(core, target);
  try {
    return await dispatchPrincipalJob();
  } finally {
    principalTargets.delete(core);
    void core.startQueuedTasks();
  }
}

export function slotHolders(core: DesktopSession): SlotHolder[] {
  const target = principalTargets.get(core);
  if (!target) return core.tasks;
  return [
    ...core.tasks,
    { id: core.main.id, state: "running", executionTarget: target },
  ];
}

const FREE_REMOTE_POLL_MS = 250;

interface RemoteReservation {
  core: DesktopSession;
  task: Task;
  policy: Policy;
  machines: () => ExecutionSnapshot["machines"];
  checkPolicy(): void;
}

async function reserveFreeRemote({
  core,
  task,
  policy,
  machines,
  checkPolicy,
}: RemoteReservation) {
  const required = task.requestedMachineId;
  const preferred = required ?? task.executionTarget;
  const moveReservation = (target?: string) => {
    if (task.executionTarget === target) return;
    task.executionTarget = target;
    if (target && preferred && target !== preferred)
      task.placementReason = "rerouted";
    core.saveTask(task);
  };
  try {
    for (;;) {
      checkPolicy();
      const inventory = machines();
      const reachable = reachableRemotes(task, policy, inventory, slotHolders(core));
      if (!reachable.length || (required && !reachable.includes(required))) return;
      const free = freeRemotes(task, policy, inventory, slotHolders(core));
      const target =
        free.find((candidate) => candidate === preferred) ?? (required ? undefined : free[0]);
      if (target) {
        moveReservation(target);
        return target;
      }
      if (core.closing || core.actors.get(task.id)?.state === "cancelling")
        return;
      moveReservation(undefined);
      await Bun.sleep(FREE_REMOTE_POLL_MS);
    }
  } finally {
    task.executionTarget ??= preferred;
  }
}

function selectPrincipalRemote(candidates: string[], free: string[]) {
  return (
    free.find((candidate) => candidate === candidates[0]) ??
    free[0] ??
    candidates[0]
  );
}

function createIsolatedSession(
  session: IsolatedSession,
  dispatch: Dispatcher,
): NativeSession {
  const { engine, options } = session;
  let active: AbortController | undefined;
  const interrupt = async () => active?.abort();
  return {
    id: "",
    isStateless: true,
    engine,
    capabilities: {
      selectedModel: options.model,
      effort: options.effort,
      models: options.model ? [options.model] : [],
      resume: false,
      multiRoot: false,
      nativeSubagents: false,
      mcp: false,
      plan: true,
    },
    async turn(prompt) {
      if (active) throw new Error("Isolated execution is already running");
      active = new AbortController();
      try {
        const { signal } = active;
        const principal = session.principal;
        if (principal)
          return await coordinateRemote(
            principal,
            prompt,
            signal,
            (request, nonce) =>
              holdPrincipalSlot(principal, session.policy.target, () =>
                executeTurn(session, request, dispatch, signal, nonce),
              ),
          );
        return await executeTurn(session, prompt, dispatch, signal);
      } catch (error) {
        if (active.signal.aborted && !(error instanceof OutcomeUnknownError)) return { status: "cancelled", text: "" };
        session.reportSetupFailure(error);
        throw error;
      } finally {
        active = undefined;
      }
    },
    interrupt,
    close: interrupt,
  };
}

interface IsolatedSession {
  principal?: DesktopSession;
  usage(usage: import("../../../../src/domain/types").UsageTotals): void;
  receipt(files: Record<string, string>): string | undefined;
  recipe(): ReturnType<typeof approvedRecipe>;
  report(
    bytes: number | undefined,
    omitted: string[],
    checks?: import("./job").ExecutionReply["checks"],
  ): void;
  engine: EngineId;
  options: SessionOptions;
  sshDirectory?: string;
  watch(): { id: string; close(): void } | undefined;
  checkPolicy(): void;
  taskContext(): string;
  attachments(): string[];
  reportSetupFailure(failure: unknown): void;
  policy: Policy;
}

const chatOnlyInstructions =
  "The open folder has no Git repository. This isolated turn is read-only and has no project files. If the request requires file changes, explain that isolated editing requires opening a Git repository root.";

const maxListedFiles = 50;

function describeOmittedFiles(omitted: string[]) {
  if (!omitted.length) return undefined;
  const listed = omitted
    .slice(0, maxListedFiles)
    .map((path) => `- ${JSON.stringify(path)}`);
  const hidden = omitted.length - listed.length;
  return [
    "These new project files exist on the user's computer but were not copied because of their size or name. Say so if you need one of them:",
    ...listed,
    ...(hidden ? [`- and ${hidden} more`] : []),
  ].join("\n");
}

const PATH_CONTINUATION = /^(?:[\w-]|\.\w)/;

function describeAttachments(copies: Map<string, string | undefined>) {
  if (!copies.size) return undefined;
  return [
    "Files the user attached, with their path in this environment. Read them there and do not edit the copies:",
    ...[...copies].map(
      ([path, copy]) =>
        `- ${JSON.stringify(path)}: ${copy ? JSON.stringify(copy) : "not copied (missing, too large or protected)"}`,
    ),
  ].join("\n");
}

function isCited(path: string, request: string) {
  return [path, JSON.stringify(path).slice(1, -1)].some((citation) => {
    for (
      let start = request.indexOf(citation);
      start >= 0;
      start = request.indexOf(citation, start + 1)
    )
      if (!PATH_CONTINUATION.test(request.slice(start + citation.length)))
        return true;
    return false;
  });
}

async function prepareIsolatedWorkspace(
  session: IsolatedSession,
  request: string,
  signal: AbortSignal,
) {
  const { options } = session;
  const readOnly = !!options.readOnly || options.mode === "plan";
  if (options.canReadWorkspace === false)
    return { files: {}, omitted: [], readOnly, notes: [] };
  const snapshot = await snapshotFiles(options.cwd, signal, {
    editing: !readOnly,
    origin: options.originCwd,
  });
  const recipe = snapshot && session.recipe();
  const goalChecks =
    session.principal?.conversation.mode === "goal" &&
    session.principal.conversation.goal?.status === "active"
      ? (recipe?.goal?.checks ?? [])
      : [];

  const files = snapshot?.files ?? {};
  const cited = session.attachments().filter((path) => isCited(path, request));
  const copies = await addAttachments(files, cited, options.originCwd);
  if (snapshot)
    session.report(
      inspectSnapshot(snapshot, recipe?.files ?? [], request),
      snapshot.omitted,
    );
  return {
    files,
    omitted: snapshot?.omitted ?? [],
    readOnly: readOnly || !snapshot,
    recipe:
      recipe && !readOnly
        ? {
            tools: recipe.tools,
            prepare: recipe.prepare,
            verify: recipe.verify,
          }
        : undefined,
    goalChecks,
    notes: [
      snapshot ? describeOmittedFiles(snapshot.omitted) : chatOnlyInstructions,
      describeAttachments(copies),
    ],
  };
}

async function requireUnchangedProject(
  session: IsolatedSession,
  verified: Pick<ProjectSnapshot, "files" | "omitted">,
  signal: AbortSignal,
) {
  const { options } = session;
  const current = await snapshotFiles(options.cwd, signal, {
    origin: options.originCwd,
  });
  const listOmitted = (omitted: string[]) =>
    JSON.stringify([...omitted].sort());
  if (
    !current ||
    projectDigest(current.files) !== projectDigest(verified.files) ||
    listOmitted(current.omitted) !== listOmitted(verified.omitted)
  )
    throw refusedCompletion(session, t("goal.projectChanged"));
}

function refusedCompletion(session: IsolatedSession, reason: string) {
  const core = session.principal;
  const goal = core?.conversation.goal;
  if (core && goal) {
    goal.attempts = (goal.attempts ?? 0) + 1;
    core.store.saveConversation(core.conversation);
  }
  return new Error(reason);
}

async function executeTurn(
  session: IsolatedSession,
  prompt: string,
  dispatch: Dispatcher,
  signal: AbortSignal,
  nonce?: string,
): Promise<TurnResult & { checks?: import("./job").ExecutionReply["checks"] }> {
  const { policy, engine, options } = session;
  const { cpu, memoryMiB, diskGiB, internet, lan, credentials, target } =
    policy;
  if (session.sshDirectory) {
    session.checkPolicy();
    return dispatchDirectoryTask(
      target,
      {
        action: "workInDirectory",
        engine: providerEngine(engine),
        directory: session.sshDirectory,
        prompt,
        readOnly: !!options.readOnly || options.mode === "plan",
        receipt: session.receipt({}),
      },
      signal,
    );
  }
  const request = [session.taskContext(), prompt].filter(Boolean).join("\n\n");
  const { files, omitted, readOnly, notes, recipe, goalChecks } =
    await prepareIsolatedWorkspace(session, request, signal);
  session.checkPolicy();
  signal.throwIfAborted();
  const receipt = session.receipt(files);
  const job = {
    ...(receipt && { receipt }),
    ...(recipe && { recipe }),
    ...(nonce && recipe && goalChecks?.length
      ? { completion: { nonce, checks: goalChecks } }
      : {}),
    engine: providerEngine(engine),
    model: options.model,
    effort: options.effort,
    readOnly,
    files,
    prompt: [options.instructions, ...notes, request]
      .filter(Boolean)
      .join("\n\n"),
    limits: { cpu, memoryMiB, diskGiB, internet, lan, credentials },
  };
  const screen = session.watch();
  let reply;
  try {
    reply = await dispatch(
      target,
      screen ? { ...job, displayId: screen.id } : job,
      signal,
    );
  } finally {
    screen?.close();
  }
  signal.throwIfAborted();
  if (reply.usage) session.usage(reply.usage);
  const action = nonce ? remoteAction(reply.text, nonce) : undefined;
  const completing = action?.action === "complete";
  const refuse = (reason: string) =>
    completing ? refusedCompletion(session, reason) : new Error(reason);
  if (action && reply.patch) throw refuse(t("core.executionChanged"));
  const ranGoalChecks =
    completing ||
    (action?.action === "invalid" && action.requested === "complete");
  if (recipe) {
    const commands =
      ranGoalChecks && goalChecks
        ? recipe.verify.concat(goalChecks)
        : recipe.verify;
    const expected = commands.map((command) => command.join(" "));
    if (
      reply.checks?.length !== expected.length ||
      reply.checks.some((check, index) => check.command !== expected[index])
    )
      throw refuse(t("execution.recipeFailed"));
    session.report(
      undefined,
      [],
      reply.checks.map((check) => ({
        ...check,
        kind: checkKind(check.command),
      })),
    );
    if (completing) {
      const failed = reply.checks
        .slice(0, recipe.verify.length)
        .find((check) => !check.passed);
      if (failed)
        throw refusedCompletion(
          session,
          t("goal.failedCheck", { command: failed.command }),
        );
      if (commands.length)
        await requireUnchangedProject(session, { files, omitted }, signal);
    }
  } else if (reply.checks?.length) session.report(undefined, [], reply.checks);
  session.checkPolicy();
  if (reply.patch) {
    if (readOnly) throw new Error("Editing is disabled for this task");
    await applyIsolatedPatch(options.cwd, files, reply.patch, signal);
    const failedCommands =
      reply.checks
        ?.filter((check) => !check.passed)
        .map((check) => check.command) ?? [];
    if (session.principal && failedCommands.length)
      session.principal.log(
        session.principal.main,
        t("execution.checksFailed", { commands: failedCommands.join(", ") }),
        "system",
        engine,
      );
  }
  return {
    text: reply.text,
    status: "completed",
    ...(completing &&
      goalChecks?.length && {
        checks: reply.checks?.slice(-goalChecks.length),
      }),
  };
}
