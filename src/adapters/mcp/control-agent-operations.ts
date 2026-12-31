import { t } from "../../i18n/core";
import type { Coordinator } from "../../application/coordinator";
import { isEngine } from "../../domain/types";
import { isRemoteDirectory } from "../../domain/execution-settings";
import { agentName } from "../../domain/agent-identity";
import { assertPrincipal } from "./control-principal";
import { listedTask } from "./control-task-views";

export function updateGoal(core: Coordinator, actorId: string, params: any) {
  assertPrincipal(core, actorId, "control.goalUpdatePrincipal");
  if (params.status !== "complete" && params.status !== "blocked")
    throw new Error(t("control.goalStatusInvalid"));
  if (typeof params.evidence !== "string" || !params.evidence.trim())
    throw new Error(t("control.goalEvidenceRequired"));
  if (params.status === "complete") return core.verifyAndCompleteGoal(actorId, params.evidence);
  return core.updateGoal(actorId, params.status, params.evidence);
}

function spawnSshTask(core: Coordinator, actorId: string, params: any) {
  assertPrincipal(core, actorId, "execution.sshPrincipalOnly");
  if (!isRemoteDirectory(params.directory))
    throw new Error(t("execution.sshDirectory"));
  const machine = core.machines
    ?.list()
    .find((candidate) => candidate.id === params.machine_id);
  if (!machine) throw new Error(t("execution.unknownMachine"));
  if (machine.kind !== "ssh" || !machine.directAllowed)
    throw new Error(t("execution.sshTaskUnavailable"));
  return core.spawn(
    actorId,
    {
      name: params.name,
      engine: core.main.engine,
      prompt: params.prompt,
      editing: params.editing,
      isolated: true,
      fresh: true,
      timeoutMs: params.timeout_ms,
      dependsOn: params.depends_on,
      requiresApplied: params.requires_applied,
      priority: params.priority,
      retryOf: params.retry_of,
    },
    { executionTarget: machine.id, sshDirectory: params.directory },
  );
}

export async function spawnAgent(core: Coordinator, actorId: string, params: any) {
  if (params.engine && !isEngine(params.engine))
    throw new Error(t("control.invalidAgent"));
  if (params.directory !== undefined && (params.context_task_ids !== undefined || params.write_paths !== undefined))
    throw new Error(t("mcp.invalidToolInput"));
  const task = params.directory !== undefined
    ? await spawnSshTask(core, actorId, params)
    : await spawnDelegate(core, actorId, params);
  const {recoveryId, recoveryTarget, recoveryDigest, ...created} = task;
  return { ...created, prompt: undefined };
}

function spawnDelegate(core: Coordinator, actorId: string, params: any) {
  return core.spawn(actorId, {
    name: params.name,
    engine: params.engine,
    prompt: params.prompt,
    rootId: params.root_id,
    editing: params.editing,
    isolated: params.isolated,
    machineId: params.machine_id,
    requirements: params.requires,
    fresh: params.fresh,
    model: params.model,
    effort: params.effort,
    timeoutMs: params.timeout_ms,
    task: params.task,
    tier: params.tier,
    reason: params.reason,
    avoid: Array.isArray(params.avoid)
      ? params.avoid.filter(isEngine)
      : undefined,
    writePaths: params.write_paths,
    contextTaskIds: params.context_task_ids,
    dependsOn: params.depends_on,
    requiresApplied: params.requires_applied,
    priority: params.priority,
    retryOf: params.retry_of,
    group: params.group,
  });
}

export function listAgents(core: Coordinator, actorId: string, group?: string) {
  const visibleTasks =
    core.actor(actorId).depth === 0
      ? core.tasks
      : core.tasks.filter(
          (task) => task.id === actorId || core.manages(actorId, task.id),
        );
  return {
    principal: {
      ...core.identity(core.main),
      state: core.main.state,
      doing: core.activity.get(core.main.id)?.title,
    },
    tasks: visibleTasks
      .filter((task) => !group || task.group === group)
      .map(listedTask),
  };
}

export function interruptAgent(core: Coordinator, actorId: string, taskId: string) {
  if (taskId === "principal") throw new Error(t("control.interruptPrincipal"));
  if (!core.manages(actorId, taskId))
    throw new Error(t("control.interruptOwnOnly"));
  return core.interruptTask(taskId).then(() => ({ requested: true }));
}

export function searchHistory(core: Coordinator, actorId: string, query: string) {
  const actor = core.actor(actorId);
  return core.store
    .search(core.conversation.id, query, actor.depth > 0 ? actor.id : undefined)
    .map((message) =>
      message.sender
        ? {
            ...message,
            sender: { ...message.sender, name: agentName(message.sender) },
          }
        : message,
    );
}
