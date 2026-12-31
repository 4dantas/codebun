import { type SentPrompt } from "../domain/message-mentions";
import { createHash } from "node:crypto";
import type { Actor } from "./actor";
import { goalInstructions, resumeGoal as resumedGoal, startGoal } from "../domain/goal";
import { pauseGoalAndCancelChecks, stopVerification } from "./goal-verification";
import type { GoalTurnsContext } from "./goal-turns";

const goalReminder =
  "CodeBun Goal mode is active: the objective, steps and rules you already received still apply (get_goal returns the current state).";

const goalContextPreference = (coordinator: GoalTurnsContext, actor: Actor) =>
  `goal-context:${coordinator.conversation.id}:${actor.engine}:${actor.session!.id}`;

export function prepareGoalInstructions(coordinator: GoalTurnsContext, actor: Actor) {
  const instructions = goalInstructions(
    coordinator.conversation.mode === "goal"
      ? coordinator.conversation.goal
      : undefined,
  );
  const session = actor.session!;
  const digest = createHash("sha256").update(instructions).digest("hex");
  const savedDigest =
    !session.isStateless && actor.goalContext?.session === session
      ? actor.goalContext.digest
      : session.id
        ? coordinator.store.preference(
            goalContextPreference(coordinator, actor),
          )
        : undefined;
  return {
    text: !instructions
      ? ""
      : savedDigest === digest
        ? goalReminder
        : instructions,
    remember() {
      if (!instructions) return;
      actor.goalContext = { session, digest };
      if (session.id && savedDigest !== digest)
        coordinator.store.setPreference(
          goalContextPreference(coordinator, actor),
          digest,
        );
    },
  };
}

export function beginGoal(coordinator: GoalTurnsContext, prompt: SentPrompt): void {
  const goal = coordinator.conversation.goal;
  coordinator.conversation.goal =
    !goal || goal.status === "complete"
      ? { ...startGoal(prompt.text, new Date()), ...(prompt.mentionRanges && { mentionRanges: prompt.mentionRanges }) }
      : resumedGoal(goal);
  stopVerification(goal);
  coordinator.store.saveConversation(coordinator.conversation);
}

export function pauseAndSaveGoal(
  coordinator: GoalTurnsContext,
  pauseReason: string,
): void {
  if (!coordinator.conversation.goal) return;
  coordinator.conversation.goal = pauseGoalAndCancelChecks(
    coordinator.conversation.goal,
    pauseReason,
  );
  coordinator.store.saveConversation(coordinator.conversation);
}

export function clearNativePromptContext(
  coordinator: GoalTurnsContext,
  principal: Actor,
): void {
  principal.conversationContext = undefined;
  const conversationPreference = `conversation-context:${coordinator.conversation.id}:${principal.engine}:${principal.session!.id}`;
  if (
    principal.session!.id &&
    coordinator.store.preference(conversationPreference) !== undefined
  )
    coordinator.store.setPreference(conversationPreference, "");
  principal.goalContext = undefined;
  if (
    principal.session!.id &&
    coordinator.store.preference(goalContextPreference(coordinator, principal))
  )
    coordinator.store.setPreference(
      goalContextPreference(coordinator, principal),
      "",
    );
}
