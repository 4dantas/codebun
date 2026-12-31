import { errorMessage } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import { composeMessage } from "../../../../src/adapters/workspace/composer-content";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import { returnDraftTo } from "./returned-draft";
export { voiceCommands } from "./voice-commands";
export { taskCommands } from "./task-commands";

export function messageSubmissionCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    submit: (input) => submitDraft(context, input),
    steer: ({ text }) => steerTurn(context, text),
  } satisfies Partial<Handlers>;
}

interface Submission<Session extends DesktopSession> {
  context: HostCommandsContext<Session>;
  core: Session;
  draft: string;
  attachments: Parameters<typeof composeMessage>[1] & {};
  text: string;
}

function submitDraft<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  { text: draft, attachments = [], keepDraft }: Parameters<Handlers["submit"]>[0],
) {
  const core = context.core;
  const text = composeMessage(draft, attachments);
  if (!text) return;
  if (!keepDraft) clearStoredDraft(core);
  const submission = { context, core, draft, attachments, text };
  const sideQuestion = /^\/btw(?:\s+([\s\S]*))?$/.exec(draft);
  if (sideQuestion)
    return askAboutDraft(submission, sideQuestion[1] ?? "");
  if (draft.startsWith("/") && !attachments.length)
    return runSlashCommand(submission);
  sendMessage(submission);
}

function clearStoredDraft(core: DesktopSession) {
  const id = core.conversation.id;
  core.store.setPreference(`draft:${id}`, "");
  core.store.setPreference(`attachments:${id}`, "[]");
}

function restoreSubmittedDraft<Session extends DesktopSession>({
  context,
  core,
  draft,
  attachments,
}: Submission<Session>) {
  returnDraftTo(core, context, { text: draft, attachments });
}

function askAboutDraft<Session extends DesktopSession>(
  submission: Submission<Session>,
  question: string,
) {
  const { context, core, attachments } = submission;
  return context.runCommand(async () => {
    try {
      if (context.isWelcomeScreen) throw new Error(t("host.noFolder"));
      await context.btw.ask(question);
      if (attachments.length && core === context.core)
        context.options.emit("restoreDraft", { text: "", attachments });
    } catch (error) {
      restoreSubmittedDraft(submission);
      throw error;
    }
  });
}

function runSlashCommand<Session extends DesktopSession>(
  submission: Submission<Session>,
) {
  const { context, text } = submission;
  return context.runCommand(() =>
    context.slash(text).catch((error) => {
      restoreSubmittedDraft(submission);
      throw error;
    }),
  );
}

function sendMessage<Session extends DesktopSession>(
  submission: Submission<Session>,
) {
  const { context, core, draft, attachments, text } = submission;
  const recordedBefore = core.lastRecordedPromptId;
  context.guarded("message", () =>
    context
      .submitUserMessage(text, { draft, attachments })
      .then((accepted) => {
        if (!accepted && core.lastRecordedPromptId === recordedBefore)
          restoreSubmittedDraft(submission);
      }),
  );
}

function steerTurn<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  text: string,
) {
  const core = context.core;
  const conversationId = core.conversation.id;
  const draftKey = `draft:${conversationId}`;
  const hasMatchingDraft = () => {
    const attachments = core.store.preference(`attachments:${conversationId}`);
    return core.store.preference(draftKey) === text &&
      (attachments === undefined || attachments === "[]");
  };
  context.guarded("steer", async () => {
    const hadMatchingDraft = hasMatchingDraft();
    if (!(await wasSteered(context, core, text))) return;
    if (hadMatchingDraft && hasMatchingDraft()) core.store.setPreference(draftKey, "");
  });
}

async function wasSteered<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  core: Session,
  text: string,
) {
  const restoreDraft = () => returnDraftTo(core, context, { text, attachments: [] });
  try {
    if (context.isWelcomeScreen) throw new Error(t("host.noFolder"));
    if (context.pendingSettings?.core === core)
      throw new Error(t("core.waitSwitch"));
    const recordedBefore = core.lastRecordedPromptId;
    if (!(await core.steer(text)) && core.lastRecordedPromptId === recordedBefore) {
      restoreDraft();
      return false;
    }
    return true;
  } catch (error) {
    restoreDraft();
    context.toast("error", errorMessage(error));
    return false;
  }
}
