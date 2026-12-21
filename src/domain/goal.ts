import { t } from "../i18n/core";
import type { GoalState, GoalStep, GoalStepStatus } from "./types";

const stepStatuses = new Set<GoalStepStatus>([
  "pending",
  "in_progress",
  "done",
  "blocked",
]);

export function startGoal(objective: string, startedAt: Date): GoalState {
  const normalizedObjective = objective.trim();
  if (!normalizedObjective) throw new Error(t("goal.describe"));
  return {
    objective: normalizedObjective,
    status: "active",
    turns: 0,
    startedAt: startedAt.toISOString(),
  };
}

export function pauseGoal(goal: GoalState, pauseReason?: string): GoalState {
  return goal.status === "active" ? { ...goal, status: "paused", pauseReason } : goal;
}

export function resumeGoal(goal: GoalState): GoalState {
  if (goal.status === "complete") throw new Error(t("goal.alreadyComplete"));
  return { ...goal, status: "active", pauseReason: undefined };
}

export function setGoalSteps(
  goal: GoalState,
  proposedSteps: Array<{ id?: string; title: string; status: GoalStepStatus; note?: string }>,
): GoalState {
  if (!Array.isArray(proposedSteps) || !proposedSteps.length)
    throw new Error(t("goal.stepsRequired"));
  const steps: GoalStep[] = proposedSteps.slice(0, 24).map((step, index) => {
    const title = typeof step?.title === "string" ? step.title.trim() : "";
    if (!title) throw new Error(t("goal.stepTitleRequired"));
    if (!stepStatuses.has(step.status))
      throw new Error(t("goal.stepStatusInvalid"));
    const id =
      (typeof step.id === "string" && step.id.trim()) || `step-${index + 1}`;
    const note = typeof step.note === "string" ? step.note.trim() || undefined : undefined;
    return { id, title, status: step.status, ...(note ? { note } : {}) };
  });
  return {
    ...goal,
    steps,
    readinessChecked: true,
  };
}

export function finishGoal(
  goal: GoalState,
  status: "complete" | "blocked",
  evidence: string,
): GoalState {
  if (goal.status !== "active") throw new Error(t("goal.mustBeActive"));
  if (status !== "complete" && status !== "blocked")
    throw new Error(t("goal.statusInvalid"));
  const report = evidence.trim();
  if (!report) throw new Error(t("goal.evidenceRequired"));
  return { ...goal, status, evidence: report };
}

export function goalInstructions(goal?: GoalState): string {
  if (!goal) return "";
  const steps = goal.steps?.length
    ? "\nCurrent steps:\n" +
      goal.steps
        .map(
          (step, index) =>
            `${index + 1}. [${step.status}] (${step.id}) ${step.title}${step.note ? ` — ${step.note}` : ""}`,
        )
        .join("\n")
    : "";
  return `CODEBUN GOAL
Objective: ${goal.objective}
${goal.budget ? "Budget: " + JSON.stringify(goal.budget) + ". CodeBun checks approved commands before completion. " : ""}
Status: ${goal.status}${goal.evidence ? "\nLast evidence: " + goal.evidence : ""}${steps}
Workflow for CodeBun Goal mode:
1. Readiness check first: evaluate whether you have everything needed before editing or running tasks. If critical requirements, constraints, or user preferences are missing or ambiguous, DO NOT guess or loop — call the CodeBun ask_user tool (or use available discovery/question skills such as superpowers) to clarify before proceeding.
2. Step checklist: define and maintain the goal's structured steps with CodeBun's update_goal_steps tool (statuses: pending, in_progress, done, blocked) as you make progress.
3. Completion: a normal text answer does not complete a Goal. Only the current principal can call CodeBun's update_goal tool with status complete or blocked and concrete evidence. Use CodeBun's MCP tools (get_goal, update_goal_steps, update_goal, ask_user), not provider-specific goal tools. Before complete, verify the result, report actual checks, and resolve or review outstanding delegated work and changes. If user input or an external dependency prevents progress, record blocked or call ask_user. Do not invent completed tests or silently change the user's provider, billing or permissions. After an interruption or restart, wait for an explicit resume; do not replay earlier effects.
END CODEBUN GOAL`;
}

export const resumeGoalPrompt =
  "Resume the preserved CodeBun goal. Inspect the current state and steps before continuing; do not repeat earlier effects.";
export const continueGoalPrompt =
  "Continue the CodeBun goal from the current state and steps. Keep steps accurate with update_goal_steps. If critical information is missing or user input is needed, call ask_user instead of looping. A partial answer does not end the goal; call update_goal once it is verified or concretely blocked.";
