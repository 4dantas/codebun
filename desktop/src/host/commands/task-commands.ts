import { autopilotCommands } from "./autopilot-commands";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import { requireEngine } from "./host-command-validation";
import { computerController } from "../computer-control/controller";
import { readPermissionMode } from "../computer-control/automatic-permissions";

export function taskCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    ...autopilotCommands(context),
    setReviewDeliveries: ({ enabled }) =>
      context.core.setReviewDeliveries(enabled === true),
    reviewStart: async (input) => {
      await context.core.requestReview(
        "rootId" in input
          ? { rootId: String(input.rootId) }
          : { taskId: String(input.taskId) },
      );
    },
    decideReviewFinding: ({ id, finding, action }) =>
      context.core.decideReviewFinding(String(id), String(finding), action),
    agentLiveFrame: (request) =>
      context.core.taskBrowsers?.frame(request) ?? { state: "closed" as const },
    agentLiveControl: (request) => context.core.taskBrowsers?.control(request),
    computerControlNoticeShown: ({ id }) => computerController.noticeShown(String(id)),
    computerControlAnswer: (answer) =>
      computerController.answer(String(answer.id), answer.allow === true, answer.always === true, readPermissionMode(answer)),
    computerControlSet: ({ action }) =>
      context.guarded("computer control", () => computerController.set(action)),
    agentLiveInput: (request) => context.core.taskBrowsers?.input(request),
    nativeAgentDetail: (address) => context.core.nativeAgentConversations.detail(context.core, address),
    nativeAgentMessage: (input) => context.core.nativeAgentConversations.message(context.core, input),
    taskDetail: ({ id }) => {
      const task = context.core.tasks.find((candidate) => candidate.id === id);
      if (!task) throw new Error(t("core.taskNotFound"));
      return {
        task,
        messages: context.core.store.messages(
          context.core.conversation.id,
          400,
          { before: Number.MAX_SAFE_INTEGER, actorId: id },
        ),
      };
    },
    taskStop: ({ id }) =>
      context.runCommand(() => context.core.interruptTask(id)),
    taskMessage: async ({ id, text }) => {
      await context.slash(`/message ${id} ${text}`);
    },
    taskCompare: async ({ prompt, choices }) => {
      if (context.isWelcomeScreen) throw new Error(t("host.noFolder"));
      if (!Array.isArray(choices) || choices.length < 2 || choices.length > 4)
        throw new Error(t("cmd.bestOfNUsage"));
      for (const choice of choices) requireEngine(choice.engine);
      const comparison = await context.core.compare(
        choices,
        String(prompt ?? ""),
      );
      return {
        group: comparison.group,
        taskIds: comparison.tasks.map((task) => task.id),
      };
    },
    chooseComparisonTask: async ({ id }) => {
      const choice = await context.core.choose(String(id));
      if (choice.status === "conflict" && choice.error)
        context.toast("error", choice.error);
      return { ...choice, patch: undefined };
    },
  } satisfies Partial<Handlers>;
}
