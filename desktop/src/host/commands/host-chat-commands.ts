import { messageSubmissionCommands } from "./message-submission-commands";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import { ConversationResources } from "../sessions/conversation-resources";
import { promptHistoryWorkspaces } from "../sessions/host-projects";
import { promptCommands } from "./prompt-commands";
export { voiceCommands } from "./voice-commands";
export { taskCommands } from "./task-commands";

export function chatCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    ...messageSubmissionCommands(context),
    ...sideConversationCommands(context),
    ...conversationControlCommands(context),
  } satisfies Partial<Handlers>;
}

function sideConversationCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    openSideConversation: async () => {
      await context.swapQueue;
      if (context.isWelcomeScreen) throw new Error(t("host.noFolder"));
      await context.btw.open();
    },
    askSideConversation: async ({ question }) => {
      await context.swapQueue;
      if (context.isWelcomeScreen) throw new Error(t("host.noFolder"));
      await context.btw.ask(question);
    },
    setSideConversationModel: ({ model }) => context.btw.setModel(model),
    closeSideConversation: () => context.btw.close(),
  } satisfies Partial<Handlers>;
}

function conversationControlCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  const resources = new ConversationResources();
  return {
    conversationResources: ({ conversationId }) => resources.read(context.core, conversationId),
    stopSessionWork: () => context.runCommand(() => context.core.stopMain()),
    saveDraft: ({ text, attachments, conversationId }) => {
      const { conversation, store } = context.core;
      const draftConversationId = conversationId ?? conversation.id;
      store.writeSessionChanges(() => {
        store.setPreference(`draft:${draftConversationId}`, text);
        store.setPreference(`attachments:${draftConversationId}`, JSON.stringify(attachments));
      });
    },
    ...promptCommands(() => context.core, () => promptHistoryWorkspaces(context.core)),
    answerPermission: ({ id, answer }) => context.core.answer(id, answer),
    queueRemove: ({ id }) => !!context.core.removeQueuedMessage(id),
    queueSendNow: ({ id }) =>
      context.runCommand(() => context.core.sendNow(id)),
    queueResume: () => context.runCommand(() => context.core.resumeQueue()),
    loadEarlierMessages: () => {
      context.loadEarlierMessages();
      context.schedule();
    },
    goalAction: ({ action }) =>
      context.runCommand(() => applyGoalAction(context.core, action)),
    planDecision: (input) =>
      context.runCommand(() => context.core.applyPlanDecision(input)),
    modalChoose: ({ id, choiceValue }) => {
      const pendingChoice = context.pendingModalChoice;
      if (pendingChoice?.id !== id) return;
      context.runCommand(() => pendingChoice.run(choiceValue));
    },
  } satisfies Partial<Handlers>;
}

function applyGoalAction(
  core: DesktopSession,
  action: Parameters<Handlers["goalAction"]>[0]["action"],
) {
  if (action === "pause") return core.pauseGoal();
  if (action === "resume") return core.resumeGoal();
  if (action === "new") return core.clearGoalForNew();
  return core.removeGoal();
}
