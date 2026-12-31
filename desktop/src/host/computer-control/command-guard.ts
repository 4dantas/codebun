import { autopilotFeatureId } from "../../../../src/domain/autopilot/types";
import { t } from "../../../../src/i18n/core";
import { computerControlFeatureId } from "../../../../src/domain/computer-control/types";
import { computerController } from "./controller";

type CommandHandlers = Record<string, (input: unknown) => unknown>;

export const authorityCommands = [
  "submit",
  "steer",
  "askSideConversation",
  "queueSendNow",
  "queueResume",
  "answerPermission",
  "computerControlAnswer",
  "autopilotAnswer",
  "autopilotSet",
  "autopilotInput",
  "autopilotInstall",
  "autopilotUninstall",
  "planDecision",
  "goalAction",
  "modalChoose",
  "configure",
  "featureEnable",
  "plugin",
  "taskMessage",
  "nativeAgentMessage",
  "taskCompare",
  "chooseComparisonTask",
  "projectCommandRun",
  "remoteStart",
  "setExecutionSettings",
  "setDelegation",
  "setAutoDelegate",
  "setReviewDeliveries",
  "setAutoEscalate",
  "setRoutingLearning",
  "setLimits",
  "mcpRegistrySave",
  "mcpRegistryToggle",
  "sessionDelete",
];

function changesNothingAboutControl(command: string, input: unknown) {
  if (command === "computerControlAnswer") {
    const answer = input as { automatic?: unknown; bypass?: unknown } | null;
    return answer?.automatic !== true && answer?.bypass !== true;
  }
  const featureId = (input as { id?: unknown } | null)?.id;
  return command === "plugin" && featureId !== computerControlFeatureId && featureId !== autopilotFeatureId;
}

export function ignoreAgentInput<Handlers extends CommandHandlers>(
  handlers: Handlers,
  controller: Pick<typeof computerController, "mayEchoInput"> = computerController,
): Handlers {
  const guarded: CommandHandlers = { ...handlers };
  for (const command of authorityCommands) {
    const handler = handlers[command];
    if (!handler) continue;
    guarded[command] = (input) => {
      if (controller.mayEchoInput() && !changesNothingAboutControl(command, input))
        throw new Error(t("computer.commandIgnored"));
      return handler(input);
    };
  }
  return guarded as Handlers;
}
