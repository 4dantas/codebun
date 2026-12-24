import { runProjectOperation } from "./project-panel";
import { acknowledgeTaskReport, getReportPage, reportPreview } from "../../application/task-reports";
import { parseBrowserAction } from "./live-browser";
import { isAbsolute, resolve } from "node:path";
import { memoryRequest } from "./memory";
import { isMachineOperation, runMachineOperation } from "./machines";
import { t } from "../../i18n/core";
import type { Coordinator } from "../../application/coordinator";
import { isEngine, terminalStates, type Task } from "../../domain/types";
import { isRemoteDirectory } from "../../domain/execution-settings";
import { agentName } from "../../domain/agent-identity";
import { proposeModelProfile } from "../../application/model-profiles";
import { activeManagedSkills, readManagedSkill } from "./registry";
import { requestMcpSecret } from "./agent-mcp-secrets";
import { requestSecretSchema, updateMcpServer, updateMcpServerSchema } from "./agent-mcp-servers";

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
    recoveryId,
    recoveryTarget,
    recoveryDigest,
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
    | "models.principalOnly"
    | "execution.sshPrincipalOnly",
) {
  if (core.actor(actorId) !== core.main) throw new Error(t(messageKey));
}

function updateGoal(core: Coordinator, actorId: string, params: any) {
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

async function spawnAgent(core: Coordinator, actorId: string, params: any) {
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

function resolveActorPath(core: Coordinator, actorId: string, path: string) {
  if (isAbsolute(path)) return path;
  const actor = core.actor(actorId);
  const folder = core.conversation.workspace.folders.find(folder =>
    folder.id === (actor.task?.rootId ?? core.conversation.workspace.activeRootId));
  const directory = actor.metrics?.cwd ?? actor.task?.changeSet?.executionRoot ?? folder?.path;
  return directory ? resolve(directory, path) : path;
}

function showInPanel(core: Coordinator, actorId: string, target: { url?: string; path?: string; line?: number }) {
  if (!target.url === !target.path) throw new Error(t("control.panelTarget"));
  const path = target.path && resolveActorPath(core, actorId, target.path);
  core.emit("panelShow", {
    conversationId: core.conversation.id,
    ...(target.url ? { url: target.url } : { path, line: target.line }),
  });
  if (core.editor?.isConversationOpen() === false)
    return { shown: false, reason: t("control.panelNotOpen") };
  return { shown: true };
}

function drawOnWhiteboard(core: Coordinator, request: string) {
  if (core.editor?.canDrawOnWhiteboard() === false)
    return { requested: false, reason: t("control.whiteboardUnavailable") };
  core.emit("whiteboardRequest", {
    conversationId: core.conversation.id,
    request,
  });
  return { requested: true };
}

function requireEditor(core: Coordinator) {
  if (!core.editor) throw new Error(t("control.editorUnavailable"));
  return core.editor;
}

function readDiagnostics(core: Coordinator, actorId: string, paths: string[] | undefined) {
  const resolved = paths?.map((path) => resolveActorPath(core, actorId, path));
  return requireEditor(core).diagnostics(resolved?.length ? resolved : undefined);
}

function readEditorState(core: Coordinator) {
  return requireEditor(core).snapshot() ?? null;
}

function skillProjectPath(core: Coordinator, actorId: string): string | undefined {
  const actor = core.actor(actorId);
  const rootId = actor.task?.rootId ?? core.conversation.workspace.activeRootId;
  return actor.metrics?.origin ?? core.conversation.workspace.folders.find((folder) => folder.id === rootId)?.path;
}

export async function runControlOperation(
  core: Coordinator,
  actorId: string,
  method: string,
  params: any,
) {
  if (isMachineOperation(method))
    return runMachineOperation(core, actorId, method, params);
  switch (method) {
    case "remember":
    case "recall":
    case "forget":
      return memoryRequest(core, actorId, method, params);
    case "end_call":
      return core.requestCallEnd(actorId);
    case "ask_principal":
      return core.askPrincipal(actorId, params.message);
    case "ask_delegate":
      return core.askDelegate(actorId, params.message);
    case "ask_user":
      return core.askUser(actorId, params);
    case "request_secret": {
      const request = requestSecretSchema.safeParse(params);
      if (!request.success) throw new Error(t("mcp.invalidToolInput"));
      return requestMcpSecret(core, actorId, request.data);
    }
    case "update_mcp_server": {
      const update = updateMcpServerSchema.safeParse(params);
      if (!update.success) throw new Error(t("mcp.invalidToolInput"));
      return updateMcpServer(core, actorId, update.data);
    }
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
    case "wait_agent": {
      const task = await core.waitTask(actorId, params.task_id, params.timeout_ms);
      acknowledgeTaskReport(core.actor(actorId), task);
      const view = taskView(task);
      if (params.preview && view.result) view.result = reportPreview(view.result);
      return view;
    }
    case "interrupt_agent":
      return interruptAgent(core, actorId, params.task_id);
    case "get_context":
      if (params.task_id !== undefined) return getReportPage(core, actorId, params);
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
    case "live_browser": {
      const task = core.actor(actorId).task;
      if (!core.taskBrowsers || !task || task.id !== actorId)
        throw new Error(t("control.browserUnavailable"));
      return core.taskBrowsers.perform(task.id, parseBrowserAction(params));
    }
    case "show_in_panel":
      return showInPanel(core, actorId, params);
    case "draw_on_whiteboard":
      return drawOnWhiteboard(core, params.request);
    case "get_diagnostics":
      return readDiagnostics(core, actorId, params.paths);
    case "list_project_commands":
    case "run_project_command":
    case "list_project_containers":
    case "start_project_container":
      return runProjectOperation(core, actorId, method, params);
    case "get_editor_state":
      return readEditorState(core);
    case "list_skills":
      return activeManagedSkills(skillProjectPath(core, actorId));
    case "read_skill":
      return readManagedSkill(params.name, skillProjectPath(core, actorId));
    default:
      throw new Error(t("control.unknownOperation"));
  }
}
