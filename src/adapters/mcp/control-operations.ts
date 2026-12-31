import { usePrivateValue } from "./private-operation";
import { runProjectOperation } from "./project-panel";
import { acknowledgeTaskReport, getReportPage, reportPreview } from "../../application/task-reports";
import { parseBrowserAction } from "./live-browser";
import { parseAutopilotRequest } from "./autopilot";
import { parseComputerAction } from "./computer-control";
import { memoryRequest } from "./memory";
import { isMachineOperation, runMachineOperation } from "./machines";
import { t } from "../../i18n/core";
import type { Coordinator } from "../../application/coordinator";
import { proposeModelProfile } from "../../application/model-profiles";
import { activeManagedSkills, readManagedSkill } from "./registry";
import { requestMcpSecret } from "./agent-mcp-secrets";
import { requestSecretSchema, updateMcpServer, updateMcpServerSchema } from "./agent-mcp-servers";
import { assertPrincipal } from "./control-principal";
import { taskView } from "./control-task-views";
import {
  interruptAgent,
  listAgents,
  searchHistory,
  spawnAgent,
  updateGoal,
} from "./control-agent-operations";
import {
  drawOnWhiteboard,
  readDiagnostics,
  readEditorState,
  showInPanel,
  skillProjectPath,
} from "./control-editor-operations";

interface ControlCall {
  core: Coordinator;
  actorId: string;
  method: string;
  params: any;
}

type ControlOperation = (call: ControlCall) => unknown;

const memoryOperation: ControlOperation = ({ core, actorId, method, params }) =>
  memoryRequest(core, actorId, method as "remember" | "recall" | "forget", params);

const projectOperation: ControlOperation = ({ core, actorId, method, params }) =>
  runProjectOperation(
    core,
    actorId,
    method as Parameters<typeof runProjectOperation>[2],
    params,
  );

function requestSecret({ core, actorId, params }: ControlCall) {
  const request = requestSecretSchema.safeParse(params);
  if (!request.success) throw new Error(t("mcp.invalidToolInput"));
  return requestMcpSecret(core, actorId, request.data);
}

function updateServer({ core, actorId, params }: ControlCall) {
  const update = updateMcpServerSchema.safeParse(params);
  if (!update.success) throw new Error(t("mcp.invalidToolInput"));
  return updateMcpServer(core, actorId, update.data);
}

async function waitAgent({ core, actorId, params }: ControlCall) {
  const task = await core.waitTask(actorId, params.task_id, params.timeout_ms);
  acknowledgeTaskReport(core.actor(actorId), task);
  const view = taskView(task);
  if (params.preview && view.result) view.result = reportPreview(view.result);
  return view;
}

function getContext({ core, actorId, params }: ControlCall) {
  if (params.task_id !== undefined) return getReportPage(core, actorId, params);
  return {
    text: core.context(core.actor(actorId), params.after_message_id ?? params.after_id ?? 0),
    roots: core.conversation.workspace.folders,
  };
}

function useLiveBrowser({ core, actorId, params }: ControlCall) {
  const task = core.actor(actorId).task;
  if (!core.taskBrowsers || !task || task.id !== actorId)
    throw new Error(t("control.browserUnavailable"));
  return core.taskBrowsers.perform(task.id, parseBrowserAction(params));
}

function useAutopilot({ core, actorId, params }: ControlCall) {
  if (!core.autopilot?.canUse(actorId)) throw new Error(t("autopilot.unavailable"));
  const { action, screenName } = parseAutopilotRequest(params);
  return core.autopilot.perform(actorId, action, screenName);
}

function controlComputer({ core, actorId, params }: ControlCall) {
  if (!core.computerControl?.canUse(actorId)) throw new Error(t("computer.unavailable"));
  return core.computerControl.perform(actorId, parseComputerAction(params));
}

const controlOperations = new Map<string, ControlOperation>([
  ["remember", memoryOperation],
  ["recall", memoryOperation],
  ["forget", memoryOperation],
  ["end_call", ({ core, actorId }) => core.requestCallEnd(actorId)],
  ["ask_principal", ({ core, actorId, params }) => core.askPrincipal(actorId, params.message)],
  ["ask_delegate", ({ core, actorId, params }) => core.askDelegate(actorId, params.message)],
  ["ask_user", ({ core, actorId, params }) => core.askUser(actorId, params)],
  ["use_secret", ({ core, actorId, params }) => usePrivateValue(core, actorId, params)],
  ["request_secret", requestSecret],
  ["update_mcp_server", updateServer],
  [
    "get_goal",
    ({ core, actorId }) => {
      assertPrincipal(core, actorId, "control.goalReadPrincipal");
      return core.goalStatus() ?? null;
    },
  ],
  ["update_goal", ({ core, actorId, params }) => updateGoal(core, actorId, params)],
  [
    "update_goal_steps",
    ({ core, actorId, params }) => {
      assertPrincipal(core, actorId, "control.goalUpdatePrincipal");
      return core.updateGoalSteps(actorId, params.steps);
    },
  ],
  [
    "exit_plan_mode",
    ({ core, actorId, params }) => {
      assertPrincipal(core, actorId, "control.goalUpdatePrincipal");
      return core.proposePlanExit(actorId, {
        summary: params.summary,
        recommendedMode: params.recommended_mode,
        goalObjective: params.goal_objective,
        steps: params.steps,
      });
    },
  ],
  [
    "propose_model_profile",
    ({ core, actorId, params }) => {
      assertPrincipal(core, actorId, "models.principalOnly");
      return proposeModelProfile(core.store, params);
    },
  ],
  ["spawn_agent", ({ core, actorId, params }) => spawnAgent(core, actorId, params)],
  ["list_agents", ({ core, actorId, params }) => listAgents(core, actorId, params.group)],
  ["send_message", ({ core, actorId, params }) => core.message(actorId, params.target, params.message)],
  ["wait_agent", waitAgent],
  ["interrupt_agent", ({ core, actorId, params }) => interruptAgent(core, actorId, params.task_id)],
  ["get_context", getContext],
  ["search_history", ({ core, actorId, params }) => searchHistory(core, actorId, params.query)],
  ["review_changes", ({ core, actorId, params }) => core.review(actorId, params.task_id)],
  [
    "apply_changes",
    async ({ core, actorId, params }) => ({
      ...(await core.apply(actorId, params.task_id, params.revision)),
      patch: undefined,
    }),
  ],
  ["live_browser", useLiveBrowser],
  ["use_autopilot", useAutopilot],
  ["control_computer", controlComputer],
  ["show_in_panel", ({ core, actorId, params }) => showInPanel(core, actorId, params)],
  ["draw_on_whiteboard", ({ core, params }) => drawOnWhiteboard(core, params.request)],
  ["get_diagnostics", ({ core, actorId, params }) => readDiagnostics(core, actorId, params.paths)],
  ["list_project_commands", projectOperation],
  ["run_project_command", projectOperation],
  ["list_project_containers", projectOperation],
  ["start_project_container", projectOperation],
  ["get_editor_state", ({ core }) => readEditorState(core)],
  ["list_skills", ({ core, actorId }) => activeManagedSkills(skillProjectPath(core, actorId))],
  [
    "read_skill",
    ({ core, actorId, params }) => readManagedSkill(params.name, skillProjectPath(core, actorId)),
  ],
]);

export async function runControlOperation(
  core: Coordinator,
  actorId: string,
  method: string,
  params: any,
) {
  if (isMachineOperation(method))
    return runMachineOperation(core, actorId, method, params);
  const operation = controlOperations.get(method);
  if (!operation) throw new Error(t("control.unknownOperation"));
  return operation({ core, actorId, method, params });
}
