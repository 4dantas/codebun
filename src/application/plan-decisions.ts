import { randomUUID } from "node:crypto";
import { t } from "../i18n/core";
import { setGoalSteps, startGoal } from "../domain/goal";
import { send } from "./principal-turns";
import type { GoalStep, GoalStepStatus, PlanProposal } from "../domain/types";
import { type GoalTurnsContext, requireGoalPrincipal } from "./goal-turns";

export function proposePlanExit(
  coordinator: GoalTurnsContext,
  actorId: string,
  proposal: {
    summary: string;
    recommendedMode: "auto" | "goal";
    goalObjective?: string;
    steps?: Array<{
      id?: string;
      title: string;
      status?: GoalStepStatus;
      note?: string;
    }>;
  },
): PlanProposal {
  requireGoalPrincipal(coordinator, actorId);
  if (coordinator.conversation.mode !== "plan")
    throw new Error(t("core.planModeRequired"));
  const summary =
    typeof proposal?.summary === "string" ? proposal.summary.trim() : "";
  if (!summary) throw new Error(t("goal.evidenceRequired"));
  const recommendedMode = proposal.recommendedMode === "goal" ? "goal" : "auto";
  const goalObjective =
    typeof proposal.goalObjective === "string"
      ? proposal.goalObjective.trim() || undefined
      : undefined;
  const steps = normalizeProposedSteps(proposal.steps);
  coordinator.turnHadSignal = true;
  coordinator.planProposal = {
    id: randomUUID(),
    rootId: coordinator.conversation.workspace.activeRootId,
    summary,
    recommendedMode,
    ...(goalObjective ? { goalObjective } : {}),
    ...(steps?.length ? { steps } : {}),
    createdAt: new Date().toISOString(),
  };
  coordinator.notify();
  return coordinator.planProposal;
}

function normalizeProposedSteps(
  proposedSteps: Parameters<typeof proposePlanExit>[2]["steps"],
): GoalStep[] | undefined {
  if (!Array.isArray(proposedSteps) || !proposedSteps.length) return undefined;
  return proposedSteps.slice(0, 24).flatMap((step, index) => {
    const title = typeof step?.title === "string" ? step.title.trim() : "";
    if (!title) return [];
    const status =
      step.status &&
      ["pending", "in_progress", "done", "blocked"].includes(step.status)
        ? step.status
        : "pending";
    const note =
      typeof step.note === "string" ? step.note.trim() || undefined : undefined;
    return [
      {
        id:
          (typeof step.id === "string" && step.id.trim()) ||
          `step-${index + 1}`,
        title,
        status,
        ...(note ? { note } : {}),
      },
    ];
  });
}

function pendingPlanProposal(
  coordinator: GoalTurnsContext,
  proposalId: string,
): PlanProposal {
  const proposal = coordinator.planProposal;
  if (coordinator.conversation.mode !== "plan" || proposal?.id !== proposalId)
    throw new Error(t("goal.planDecided"));
  return proposal;
}

async function leavePlanMode(
  coordinator: GoalTurnsContext,
  proposal: PlanProposal,
  mode: "auto" | "goal",
): Promise<void> {
  if (proposal.rootId !== coordinator.conversation.workspace.activeRootId)
    throw new Error(t("goal.planFromAnotherFolder"));
  coordinator.planProposal = undefined;
  try {
    if (coordinator.main.busy) await coordinator.stopMain();
    await coordinator.configure({ mode });
  } catch (error) {
    if (coordinator.conversation.mode === "plan")
      coordinator.planProposal ??= proposal;
    coordinator.notify();
    throw error;
  }
}

export async function applyPlanDecision(
  coordinator: GoalTurnsContext,
  decision: {
    proposalId: string;
    mode: "auto" | "goal" | "stay";
    objective?: string;
    execute?: boolean;
  },
): Promise<void> {
  const proposal = pendingPlanProposal(coordinator, decision.proposalId);
  if (decision.mode === "stay") {
    coordinator.planProposal = undefined;
    coordinator.notify();
    return;
  }
  await leavePlanMode(coordinator, proposal, decision.mode);
  const objective =
    decision.objective?.trim() || proposal.goalObjective || proposal.summary;
  if (decision.mode === "goal") {
    let goal = startGoal(objective, new Date());
    if (proposal.steps?.length) goal = setGoalSteps(goal, proposal.steps);
    coordinator.conversation.goal = goal;
    coordinator.store.saveConversation(coordinator.conversation);
  }
  coordinator.notify();
  if (decision.execute !== false) {
    await send(coordinator, `${t("core.planApproved")}\n\n${proposal.summary}`);
  }
}
