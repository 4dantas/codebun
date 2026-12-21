import { errorMessage } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import { composeMessage } from "../../../../src/adapters/workspace/composer-content";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import { ConversationResources } from "../sessions/conversation-resources";
import { requireEngine } from "./host-command-validation";
import { promptHistoryWorkspaces } from "../sessions/host-projects";
import { promptCommands } from "./prompt-commands";
import { returnDraftTo } from "./returned-draft";

export function chatCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  const resources = new ConversationResources();
  return {
    conversationResources: ({ conversationId }) => resources.read(context.core, conversationId),
    submit: ({ text: draft, attachments = [], keepDraft }) => {
      const core = context.core;
      const text = composeMessage(draft, attachments);
      if (!text) return;
      const id = core.conversation.id;
      if (!keepDraft) {
        core.store.setPreference(`draft:${id}`, "");
        core.store.setPreference(`attachments:${id}`, "[]");
      }
      const restoreDraft = () => returnDraftTo(core, context, { text: draft, attachments });
      const sideQuestion = /^\/btw(?:\s+([\s\S]*))?$/.exec(draft);
      if (sideQuestion)
        return context.runCommand(async () => {
          try {
            if (context.isWelcomeScreen) throw new Error(t("host.noFolder"));
            await context.btw.ask(sideQuestion[1] ?? "");
            if (attachments.length && core === context.core)
              context.options.emit("restoreDraft", { text: "", attachments });
          } catch (error) {
            restoreDraft();
            throw error;
          }
        });
      if (draft.startsWith("/") && !attachments.length)
        return context.runCommand(() =>
          context.slash(text).catch((error) => {
            restoreDraft();
            throw error;
          }),
        );
      const recordedBefore = core.lastRecordedPromptId;
      context.guarded("message", () =>
        context
          .submitUserMessage(text, { draft, attachments })
          .then((accepted) => {
            if (!accepted && core.lastRecordedPromptId === recordedBefore) restoreDraft();
          }),
      );
    },
    steer: ({ text }) => {
      const core = context.core;
      const conversationId = core.conversation.id;
      const draftKey = `draft:${conversationId}`;
      const hasMatchingDraft = () => {
        const attachments = core.store.preference(`attachments:${conversationId}`);
        return core.store.preference(draftKey) === text &&
          (attachments === undefined || attachments === "[]");
      };
      const restoreDraft = () => returnDraftTo(core, context, { text, attachments: [] });
      context.guarded("steer", async () => {
        const hadMatchingDraft = hasMatchingDraft();
        try {
          if (context.isWelcomeScreen) throw new Error(t("host.noFolder"));
          if (context.pendingSettings?.core === core)
            throw new Error(t("core.waitSwitch"));
          const recordedBefore = core.lastRecordedPromptId;
          if (!(await core.steer(text)) && core.lastRecordedPromptId === recordedBefore) {
            restoreDraft();
            return;
          }
        } catch (error) {
          restoreDraft();
          context.toast("error", errorMessage(error));
          return;
        }
        if (hadMatchingDraft && hasMatchingDraft()) core.store.setPreference(draftKey, "");
      });
    },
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
      context.runCommand(() =>
        action === "pause"
          ? context.core.pauseGoal()
          : action === "resume"
            ? context.core.resumeGoal()
            : action === "new"
              ? context.core.clearGoalForNew()
              : context.core.removeGoal(),
      ),
    planDecision: (input) =>
      context.runCommand(() => context.core.applyPlanDecision(input)),
    modalChoose: ({ id, choiceValue }) => {
      const pendingChoice = context.pendingModalChoice;
      if (pendingChoice?.id !== id) return;
      context.runCommand(() => pendingChoice.run(choiceValue));
    },
  } satisfies Partial<Handlers>;
}

export function taskCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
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
          Number.MAX_SAFE_INTEGER,
          id,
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

export function voiceCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    voiceInstall: (input) => input?.cancel ? context.voice.cancelInstall() : context.voice.install(),
    dictationStart: () => context.voice.dictationStart(),
    dictationStop: () => context.voice.dictationStop(),
    dictationCancel: () => context.voice.dictationCancel(),
    callStart: async (input) => {
      await context.swapQueue;
      if (context.btw.state()) throw new Error(t("btw.inProgress"));
      return context.voice.callStart(
        typeof input?.taskId === "string" ? input.taskId : undefined,
      );
    },
    callEnd: () => context.guarded("end call", () => context.voice.callEnd()),
    callInterrupt: () => context.voice.callInterrupt(),
    callMute: ({ muted }) => context.voice.callMute(muted === true),
    setCallAgent: ({ engine, model, effort }) => {
      if (engine) requireEngine(engine);
      context.voice.setAgent(
        engine && {
          engine,
          model: typeof model === "string" ? model : undefined,
          effort: typeof effort === "string" ? effort : undefined,
        },
      );
    },
    callModels: async ({ engine, refresh }) => {
      requireEngine(engine);
      const { core } = context;
      if (refresh === true) await context.refreshModels(core, engine, !core.cachedModels(engine).length);
      return context.voice.models(context.core, engine);
    },
    voiceSettings: (changes) => context.voice.settings(changes ?? undefined),
    voiceSample: ({ speaker }) =>
      context.voice.sample({ speaker }),
  } satisfies Partial<Handlers>;
}
