import { mentionsAutopiloto } from "../domain/autopilot/mention";
import { mentionsCopiloto } from "../domain/computer-control/mention";
import type { GoalTurnsContext } from "./goal-turns";
import { type QueuedMessage } from "../domain/types";

export function screenToolsChanged(coordinator: GoalTurnsContext) {
  const { sessionHasComputerControl, sessionHasAutopilot } = coordinator.main;
  return (sessionHasComputerControl !== undefined && sessionHasComputerControl !== coordinator.canControlComputer())
    || (sessionHasAutopilot !== undefined && sessionHasAutopilot !== coordinator.canUseAutopilot());
}

function copilotoPrompt(coordinator: GoalTurnsContext, prompt: string) {
  const instruction = coordinator.canControlComputer()
    ? "For a graphical task addressed to @Copiloto, use CodeBun control_computer. Start with a screenshot and release control when finished. When two consecutive critical actions are already known for the same context and purpose, propose the second as next in the first call so the person can approve both together. Check the resulting screenshot before requesting that exact second action. When the person asks to be shown where or how to do something, point with type=point instead of doing it. The mention grants no permissions. If there is no task, explain what Copiloto can do and ask what the person needs without viewing the screen. Discussion of the feature alone requires no screen access."
    : "Copiloto is unavailable in this session. If asked to use the computer, explain the limitation and suggest checking Copiloto in Extensions. Do not access the desktop another way.";
  return `CODEBUN COPILOTO\n${instruction}\nEND CODEBUN COPILOTO\n\n${prompt}`;
}

function autopilotoPrompt(coordinator: GoalTurnsContext, prompt: string) {
  const instruction = coordinator.canUseAutopilot()
    ? "For a graphical task addressed to @Autopiloto, use CodeBun use_autopilot. Read the tool description and release the screen when finished. If there is no task, explain what Autopiloto can do without starting it."
    : "Autopiloto is unavailable in this session. If asked to use it, explain the limitation and suggest checking Autopiloto in Extensions.";
  return `CODEBUN AUTOPILOTO
${instruction}
END CODEBUN AUTOPILOTO

${prompt}`;
}

export function screenPrompt(coordinator: GoalTurnsContext, prompt: string, mentions: ScreenMentions) {
  if (mentions.mentionsCopiloto) prompt = copilotoPrompt(coordinator, prompt);
  return mentions.mentionsAutopiloto ? autopilotoPrompt(coordinator, prompt) : prompt;
}

export type ScreenMentions = { mentionsCopiloto: boolean; mentionsAutopiloto: boolean };

export function screenMentions(draft: string, attachments?: QueuedMessage["attachments"]): ScreenMentions {
  return { mentionsCopiloto: mentionsCopiloto(draft, attachments), mentionsAutopiloto: mentionsAutopiloto(draft, attachments) };
}
