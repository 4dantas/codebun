import { pauseGoal } from "../domain/goal";
import { activeRoot } from "../domain/workspace";
import type { GoalState, VerificationCheck } from "../domain/types";
import { settledStates } from "../domain/types";
import { t } from "../i18n/core";
import type { GoalTurnsContext } from "./goal-turns";

const minuteMs = 60_000;
const pendingChecks = new WeakMap<GoalState, AbortController>();

export function applyGoalBudget(context: GoalTurnsContext, goal: GoalState) {
  const root = activeRoot(context.conversation.workspace);
  const recipe = context.changes.recipe?.(root.path);
  if (
    goal.recipe &&
    (root.id !== goal.rootId || recipe?.fingerprint !== goal.recipe)
  )
    throw new Error(t("execution.invalidRecipe"));
  if (recipe?.goal && !goal.recipe) {
    const { checks, ...limits } = recipe.goal;
    goal.budget = limits;
    goal.recipe = recipe.fingerprint;
    goal.rootId = root.id;
  }
  return recipe?.goal?.checks ?? [];
}

type GoalBudget = NonNullable<GoalState["budget"]>;

export function exhaustedLimit(goal: GoalState, now = Date.now()) {
  const budget = goal.budget;
  if (!budget) return;
  if (budget.maxTurns && goal.turns >= budget.maxTurns) return "maxTurns";
  if (budget.maxAttempts && (goal.attempts ?? 0) >= budget.maxAttempts)
    return "maxAttempts";
  return isOutOfTime(goal, budget, now) ? "maxMinutes" : exhaustedSpend(goal, budget);
}

function isOutOfTime(goal: GoalState, { maxMinutes }: GoalBudget, now: number) {
  if (!maxMinutes || goal.startedAt === undefined) return false;
  return !(now - Date.parse(goal.startedAt) < maxMinutes * minuteMs);
}

function exhaustedSpend(goal: GoalState, budget: GoalBudget) {
  if (budget.maxTokens && (goal.tokens ?? 0) >= budget.maxTokens)
    return "maxTokens";
  if (budget.maxCostUsd && (goal.costUsd ?? 0) >= budget.maxCostUsd)
    return "maxCostUsd";
}

export function limitReachedNotice(
  limit: NonNullable<ReturnType<typeof exhaustedLimit>>,
) {
  return t("goal.limitReached", { limit: t(`goal.limit.${limit}`) });
}

export function stopVerification(goal?: GoalState) {
  if (goal) pendingChecks.get(goal)?.abort();
}

export function pauseGoalAndCancelChecks(goal: GoalState, reason?: string) {
  stopVerification(goal);
  return pauseGoal(goal, reason);
}

export async function verifyGoal(
  context: GoalTurnsContext,
  goal: GoalState,
  remote?: VerificationCheck[],
) {
  const commands = applyGoalBudget(context, goal);
  if (!commands.length) return;
  const root = activeRoot(context.conversation.workspace);
  const active = new AbortController();
  if (pendingChecks.has(goal)) throw new Error(t("core.processRunning"));
  pendingChecks.set(goal, active);
  try {
    goal.attempts = (goal.attempts ?? 0) + 1;
    goal.checks = [];
    context.store.saveConversation(context.conversation);
    const checks = context.remotePrincipal()
      ? remote
      : await context.changes.verifyGoal?.(root.path, commands, active.signal);
    active.signal.throwIfAborted();
    if (
      goal !== context.conversation.goal ||
      root.id !== context.conversation.workspace.activeRootId ||
      context.tasks.some((task) => !settledStates.includes(task.state))
    )
      throw new Error(t("core.goalPendingTasks"));
    applyGoalBudget(context, goal);
    goal.checks = checks ?? [];
    const failed = commands.find(
      (command, index) =>
        checks?.[index]?.passed !== true ||
        checks[index].command !== command.join(" ") ||
        checks[index].origin !==
          (context.remotePrincipal() ? "remote" : "project"),
    );
    const unexpected =
      checks && checks.length > commands.length
        ? checks[commands.length]
        : undefined;
    const command =
      failed?.join(" ") ??
      (unexpected === undefined
        ? undefined
        : String(unexpected?.command ?? ""));
    if (command !== undefined) {
      const output = checks?.find((check) => check.command === command)?.output;
      throw new Error(
        [t("goal.failedCheck", { command }), output].filter(Boolean).join("\n"),
      );
    }
  } finally {
    pendingChecks.delete(goal);
    if (goal === context.conversation.goal) {
      context.store.saveConversation(context.conversation);
      context.notify();
    }
  }
}
