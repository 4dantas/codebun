import { memoryRequest } from "./memory";
import { t } from "../../i18n/core";
import type { Coordinator } from "../../application/coordinator";
import { isEngine, terminalStates, type Task } from "../../domain/types";
import { agentName } from "../../domain/agent-identity";
import { proposeModelProfile } from "../../application/model-profiles";
import { activeManagedSkills, readManagedSkill } from "./registry";

function taskView(task: Task) {
  const {
    prompt,
    routeInput,
    shadowRoute,
    routeReason,
    tierReason,
    conversationId,
    nativeId,
    generation,
    dispatched,
    changeSet,
    review,
    result,
    error,
    ...rest
  } = task;
  const ended = terminalStates.includes(task.state);
  return {
    ...rest,
    name: agentName(task),
    ...(changeSet && {
      changeSet: {
        status: changeSet.status,
        worktree: changeSet.worktree,
        filesChanged: changeSet.filesChanged,
        linesAdded: changeSet.linesAdded,
        linesRemoved: changeSet.linesRemoved,
        conflicts: changeSet.conflicts,
        error: changeSet.error,
      },
    }),
    ...(error && { error }),
    ...(ended && { result, review }),
  };
}
function assertPrincipal(
  core: Coordinator,
  actorId: string,
  messageKey:
    | "control.goalReadPrincipal"
    | "control.goalUpdatePrincipal"
    | "models.principalOnly",
) {
  if (core.actor(actorId) !== core.main) throw new Error(t(messageKey));
}

function updateGoal(core: Coordinator, actorId: string, params: any) {
  assertPrincipal(core, actorId, "control.goalUpdatePrincipal");
  if (params.status !== "complete" && params.status !== "blocked")
    throw new Error(t("control.goalStatusInvalid"));
  if (typeof params.evidence !== "string" || !params.evidence.trim())
    throw new Error(t("control.goalEvidenceRequired"));
  return core.updateGoal(actorId, params.status, params.evidence);
}

async function spawnAgent(core: Coordinator, actorId: string, params: any) {
  if (params.engine && !isEngine(params.engine))
    throw new Error(t("control.invalidAgent"));
  const task = await core.spawn(actorId, {
    name: params.name,
    engine: params.engine,
    prompt: params.prompt,
    rootId: params.root_id,
    editing: params.editing,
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
    retryOf: params.retry_of,
    group: params.group,
  });
  return { ...task, prompt: undefined };
}

function listedTask(task: Task) {
  const view = taskView(task);
  return {
    ...view,
    promptPreview: task.prompt.slice(0, 160),
    result:
      view.result && view.result.length > 600
        ? `${view.result.slice(0, 600)}… [shortened; wait_agent returns it in full]`
        : view.result,
    review: undefined,
  };
}

function listAgents(core: Coordinator, actorId: string, group?: string) {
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

function interruptAgent(core: Coordinator, actorId: string, taskId: string) {
  if (taskId === "principal") throw new Error(t("control.interruptPrincipal"));
  if (!core.manages(actorId, taskId))
    throw new Error(t("control.interruptOwnOnly"));
  return core.interruptTask(taskId).then(() => ({ requested: true }));
}

function searchHistory(core: Coordinator, actorId: string, query: string) {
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

function showInPanel(core: Coordinator, target: { url?: string; path?: string; line?: number }) {
  if (!target.url === !target.path) throw new Error(t("control.panelTarget"));
  core.emit("panelShow", {
    conversationId: core.conversation.id,
    ...(target.url ? { url: target.url } : { path: target.path, line: target.line }),
  });
  return { shown: true };
}

export async function runControlOperation(
  core: Coordinator,
  actorId: string,
  method: string,
  params: any,
) {
  switch (method) {
    case "remember":
    case "recall":
    case "forget":
      return memoryRequest(core, actorId, method, params);
    case "ask_principal":
      return core.askPrincipal(actorId, params.message);
    case "ask_delegate":
      return core.askDelegate(actorId, params.message);
    case "ask_user":
      return core.askUser(actorId, params);
    case "get_goal":
      assertPrincipal(core, actorId, "control.goalReadPrincipal");
      return core.goalStatus() ?? null;
    case "update_goal":
      return updateGoal(core, actorId, params);
    case "update_goal_steps":
      assertPrincipal(core, actorId, "control.goalUpdatePrincipal");
      return core.updateGoalSteps(actorId, params.steps);
    case "exit_plan_mode":
      assertPrincipal(core, actorId, "control.goalUpdatePrincipal");
      return core.proposePlanExit(actorId, {
        summary: params.summary,
        recommendedMode: params.recommended_mode,
        goalObjective: params.goal_objective,
        steps: params.steps,
      });
    case "propose_model_profile":
      assertPrincipal(core, actorId, "models.principalOnly");
      return proposeModelProfile(core.store, params);
    case "spawn_agent":
      return spawnAgent(core, actorId, params);
    case "list_agents":
      return listAgents(core, actorId, params.group);
    case "send_message":
      return core.message(actorId, params.target, params.message);
    case "wait_agent":
      return taskView(
        await core.waitTask(actorId, params.task_id, params.timeout_ms),
      );
    case "interrupt_agent":
      return interruptAgent(core, actorId, params.task_id);
    case "get_context":
      return {
        text: core.context(core.actor(actorId), params.after_message_id ?? params.after_id ?? 0),
        roots: core.conversation.workspace.folders,
      };
    case "search_history":
      return searchHistory(core, actorId, params.query);
    case "review_changes":
      return core.review(actorId, params.task_id);
    case "apply_changes":
      return {
        ...(await core.apply(actorId, params.task_id, params.revision)),
        patch: undefined,
      };
    case "show_in_panel":
      return showInPanel(core, params);
    case "list_skills":
      return activeManagedSkills();
    case "read_skill":
      return readManagedSkill(params.name);
    default:
      throw new Error(t("control.unknownOperation"));
  }
}
