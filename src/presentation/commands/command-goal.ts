import type { GoalState } from "../../domain/types";
import { t } from "../../i18n/core";
import type { CommandInvocation } from "./commands";

export async function runGoalCommand(invocation: CommandInvocation): Promise<void> {
  const { core, argumentText } = invocation;
  if (argumentText === "remove" || argumentText === "clear") {
    await core.removeGoal();
    return;
  }
  if (argumentText === "pause") {
    await core.pauseGoal();
    return;
  }
  if (argumentText === "resume") {
    await core.resumeGoal();
    return;
  }
  if (argumentText && argumentText !== "status") throw new Error(t("cmd.goalUsage"));
  showGoal(invocation);
}

function showGoal({ core, interfaceActions, runReportingErrors }: CommandInvocation): void {
  const goal = core.goalStatus();
  interfaceActions.modal({
    title: t("cmd.goalTitle"),
    text: goal ? goalSummary(goal) : t("cmd.goalEmpty"),
    choices: goal ? goalChoices(goal) : [],
    choose: (value) => runReportingErrors(() => value === "pause" ? core.pauseGoal() : value === "resume" ? core.resumeGoal() : core.removeGoal()),
  });
}

function goalSummary(goal: GoalState): string {
  const status = {
    active: t("cmd.goalActive"),
    paused: t("cmd.goalPaused"),
    complete: t("cmd.goalComplete"),
    blocked: t("cmd.goalBlocked"),
  };
  return `${t("cmd.goalSummary", { status: status[goal.status], turns: goal.turns })}\n${goal.objective}${goal.evidence ? `\n\n${goal.evidence}` : ""}`;
}

function goalChoices(goal: GoalState) {
  const remove = { name: t("cmd.goalRemove"), value: "remove" };
  if (goal.status === "active") return [{ name: t("cmd.goalPause"), value: "pause" }, remove];
  if (goal.status === "paused" || goal.status === "blocked")
    return [{ name: t("cmd.goalResume"), value: "resume" }, remove];
  return [remove];
}
