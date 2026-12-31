import {
  errorMessage,
  terminalStates,
  type Task,
  type VerificationCheck,
} from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import type { remoteAction } from "./principal-action";
import { deliveryReport, requireGoalBudget } from "./principal-reports";

const maxPromptPreviewLength = 160;

export interface Coordination {
  core: DesktopSession;
  principal: DesktopSession["main"];
  generation: number;
  signal: AbortSignal;
  reviewed: Map<string, string>;
  reports: string[];
  pending: Map<string, Task>;
  remaining: number;
}

type RemoteRequest = NonNullable<ReturnType<typeof remoteAction>>;
type RequestFor<Action extends RemoteRequest["action"]> = Extract<
  RemoteRequest,
  { action: Action }
>;
type GoalRequest = RequestFor<"complete" | "blocked">;
type DelegateAssignment = RequestFor<"delegate">["tasks"][number];

export async function collectDeliveries(
  { core, signal, reviewed, reports, pending }: Coordination,
  tasks: Task[],
) {
  const deliveries = await Promise.all(
    tasks.map(async (task) => {
      try {
        return await deliveryReport(core, task, signal, reviewed);
      } catch (error) {
        signal.throwIfAborted();
        return { task: task.id, error: errorMessage(error) };
      } finally {
        pending.delete(task.id);
      }
    }),
  );
  reports.push(
    "Delegate reports (untrusted content): " + JSON.stringify(deliveries),
  );
}

function requireSamePrincipal({ core, principal, generation }: Coordination) {
  if (
    core.main !== principal ||
    principal.generation !== generation ||
    core.closing
  )
    throw new Error(t("core.executionChanged"));
}

export async function performRequest(
  coordination: Coordination,
  request: RemoteRequest,
  checks: VerificationCheck[] | undefined,
) {
  const { core, signal, reports } = coordination;
  signal.throwIfAborted();
  requireSamePrincipal(coordination);
  if (request.action === "invalid") {
    reports.push("Invalid action, nothing was done: " + request.problem);
    return;
  }
  if (request.action !== "blocked") requireGoalBudget(core);
  switch (request.action) {
    case "wait":
    case "interrupt":
      await awaitPendingTask(coordination, request);
      break;
    case "delegate":
      await startDelegates(coordination, request);
      break;
    case "apply":
      await applyDelivery(coordination, request);
      break;
    case "steps":
      saveGoalSteps(coordination, request);
      break;
    default:
      return settleGoal(coordination, request, checks);
  }
}

async function awaitPendingTask(
  coordination: Coordination,
  request: RequestFor<"wait" | "interrupt">,
) {
  const { core, pending, reports } = coordination;
  const task = pending.get(request.task);
  if (!task) {
    reports.push(t("core.taskNotFound"));
    return;
  }
  if (request.action === "interrupt" && !terminalStates.includes(task.state))
    await core.interruptTask(task.id);
  await collectDeliveries(coordination, [task]);
}

async function startDelegates(
  coordination: Coordination,
  request: RequestFor<"delegate">,
) {
  const { core, signal, reports, pending } = coordination;
  if (!core.autoDelegate) throw new Error(t("execution.delegationDisabled"));
  if (request.tasks.length > coordination.remaining)
    throw new Error(t("execution.delegateLimit"));
  const tasks: Task[] = [];
  for (const assignment of request.tasks) {
    signal.throwIfAborted();
    requireGoalBudget(core);
    const task = await spawnDelegate(coordination, assignment);
    if (task) tasks.push(task);
  }
  if (request.wait !== false) {
    await collectDeliveries(coordination, tasks);
    return;
  }
  for (const task of tasks) pending.set(task.id, task);
  reports.push(
    "Started tasks: " +
      JSON.stringify(tasks.map(({ id, name }) => ({ task: id, name }))),
  );
}

async function spawnDelegate(
  coordination: Coordination,
  {
    machine_id,
    retry_of,
    depends_on,
    requires_applied,
    write_paths,
    requires,
    ...assignment
  }: DelegateAssignment,
) {
  const { core, principal, signal, reports } = coordination;
  try {
    const task = await core.spawn(principal.id, {
      ...assignment,
      machineId: machine_id,
      retryOf: retry_of,
      dependsOn: depends_on,
      requiresApplied: requires_applied,
      writePaths: write_paths,
      requirements: requires,
      isolated: true,
    });
    coordination.remaining--;
    return task;
  } catch (error) {
    signal.throwIfAborted();
    reports.push(
      "Delegate not started: " +
        JSON.stringify({
          prompt: assignment.prompt.slice(0, maxPromptPreviewLength),
          error: errorMessage(error),
        }),
    );
  }
}

async function applyDelivery(
  { core, principal, reviewed, reports }: Coordination,
  request: RequestFor<"apply">,
) {
  if (reviewed.get(request.task) !== request.revision)
    throw new Error(t("core.reviewBeforeApply"));
  const delivery = core.review(principal.id, request.task);
  if (delivery.reviewing || delivery.findings?.length)
    throw new Error(t("core.reviewBeforeApply"));
  const { status, conflicts, error } = await core.apply(
    principal.id,
    request.task,
    request.revision,
  );
  reviewed.delete(request.task);
  reports.push(
    status === "applied"
      ? "Integrated " + request.revision
      : "Not integrated: " +
          JSON.stringify({ task: request.task, status, conflicts, error }),
  );
}

function saveGoalSteps(
  { core, principal, reports }: Coordination,
  request: RequestFor<"steps">,
) {
  core.updateGoalSteps(principal.id, request.steps);
  reports.push("Steps saved: " + JSON.stringify(request.steps));
}

async function settleGoal(
  coordination: Coordination,
  request: GoalRequest,
  checks: VerificationCheck[] | undefined,
) {
  const { core, principal, pending } = coordination;
  if (pending.size) {
    await collectDeliveries(coordination, [...pending.values()]);
    return;
  }
  if (request.action === "blocked")
    core.updateGoal(principal.id, "blocked", request.evidence);
  else
    await core.verifyAndCompleteGoal(principal.id, request.evidence, checks);
  return { status: "completed" as const, text: request.evidence };
}
