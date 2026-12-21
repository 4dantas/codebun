import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { textIn, type CoreKey } from "../../../../src/i18n/core";
import type { Locale } from "../../../../src/i18n";
import {
  errorMessage,
  isEngine,
  type RootFolder,
} from "../../../../src/domain/types";
import type { DesktopSession } from "../ports/session-port";
import type { CommandInput, Snapshot } from "../../contracts/protocol";
import {
  maxRemoteSessionTitleLength,
  maxRemoteTextLength,
  remoteSnoozeDurations,
  type RemoteCommand,
  type RemoteRequest,
  type RemoteState,
} from "../../contracts/remote";
import type { Handlers } from "../ports/host-ports";
import { readRemoteTranscript } from "./remote-transcript";

export interface RemoteDispatchContext {
  readonly swapQueue: Promise<unknown>;
  readonly core: DesktopSession;
  readonly locale: Locale;
  readonly stopping: boolean;
  snapshot: () => Snapshot;
  readonly handlers: Handlers;
  readonly swapsInProgress: number;
  readonly isWelcomeScreen: boolean;
  readonly pendingSettings:
    { core: DesktopSession; settings: CommandInput<"configure"> } | undefined;
  project: (id?: string) => RootFolder;
}

const maxRemoteIdLength = 200;
const maxRemoteEffortLength = 64;
const maxRemotePathLength = 4096;

type RejectRemoteCall = (key: CoreKey) => never;

export async function remoteCall(
  context: RemoteDispatchContext,
  request: RemoteRequest,
): Promise<unknown> {
  await context.swapQueue;
  const core = context.core;
  const reject = (key: CoreKey): never => {
    throw new Error(textIn(context.locale, key));
  };
  if (context.stopping)
    return reject("remoteHost.closed");
  if (request.name === "ready") return remoteReady(context, core, request);
  if (request.name === "sessions") return context.handlers.sessions(undefined);
  if (
    request.conversationId !== core.conversation.id ||
    request.rootId !== core.conversation.workspace.activeRootId ||
    context.swapsInProgress ||
    core.switching
  )
    return reject("remoteHost.changed");
  return dispatchRemoteCommand(
    context,
    core,
    request.name,
    request.input as RemoteInput,
    reject,
  );
}

type RemoteInput = Record<string, unknown> | undefined;
type RemoteSessionChange = Extract<
  RemoteCommand,
  "sessionRename" | "setSessionStarred" | "sessionArchive" | "sessionSnooze"
>;
type RequiredRemoteText = (key: string, maxLength?: number) => string;

function remoteReady(
  context: RemoteDispatchContext,
  core: DesktopSession,
  request: RemoteRequest,
): RemoteState {
  const snapshot = context.snapshot();
  return {
    snapshot: {
      ...snapshot,
      projectSpaces: undefined,
      execution: undefined,
      tasks: (snapshot.tasks ?? []).map(({ recoveryId, recoveryTarget, recoveryDigest, sshDirectory, remoteChecks, ...task }) => ({
        ...task,
        ...(task.changeSet && {changeSet: {...task.changeSet,
          evidence: task.changeSet.evidence?.map(path => path.split(/[\\/]/).at(-1)!),
          finishChecks: undefined }}),
        ...(task.review && { review: {...task.review, delta:undefined} }),
        ...(task.outcome && {outcome: {...task.outcome, checks:task.outcome.checks?.map(({output, ...check}) => check)}}),
      })),
      permissions: snapshot.permissions.filter((permission) => permission.kind !== "secret"),
      draft: { text: "", attachments: [] },
    },
    ...readRemoteTranscript(context, core, request),
  };
}

function remoteTextReader(
  input: RemoteInput,
  reject: RejectRemoteCall,
): RequiredRemoteText {
  return (key: string, maxLength = maxRemoteTextLength) => {
    const text = input?.[key];
    if (
      typeof text !== "string" ||
      !text.trim() ||
      text.length > maxLength ||
      text.includes("\0")
    )
      return reject("remoteHost.invalidValue");
    return text;
  };
}

function dispatchRemoteCommand(
  context: RemoteDispatchContext,
  core: DesktopSession,
  command: RemoteCommand,
  input: RemoteInput,
  reject: RejectRemoteCall,
): unknown {
  const requiredText = remoteTextReader(input, reject);
  switch (command) {
    case "configure":
      return context.handlers.configure(
        validateRemoteSettings(context, input, reject),
      );
    case "submit":
      return submitRemoteMessage(context, core, requiredText("text"), reject);
    case "steer":
    case "queueSendNow": {
      if (context.isWelcomeScreen || context.pendingSettings?.core === core ||
          !core.main.busy || core.main.state !== "running" ||
          typeof input?.startedAt !== "number" || input.startedAt !== core.main.startedAt)
        return reject("remoteHost.turnChanged");
      if (command === "queueSendNow")
        return context.handlers.queueSendNow({ id: requiredText("id", maxRemoteIdLength) });
      const text = requiredText("text");
      if (!core.main.session?.steer || text.trimStart().startsWith("/"))
        return reject("remoteHost.queue");
      return core.steer(text);
    }
    case "stopSessionWork":
      return core.stopMain();
    case "sessionNew":
      return context.handlers.sessionNew(undefined);
    case "sessionOpen":
      return openRemoteSession(
        context,
        core,
        requiredText("id", maxRemoteIdLength),
        reject,
      );
    case "rootSelect": {
      const id = requiredText("id", maxRemoteIdLength);
      context.project(id);
      return context.handlers.rootSelect({ id });
    }
    case "workspaceOpen":
      return openSavedProject(
        context,
        requiredText("path", maxRemotePathLength),
        reject,
      );
    case "taskStop":
      return context.handlers.taskStop({
        id: requiredText("id", maxRemoteIdLength),
      });
    case "answerPermission":
      return answerRemotePermission(
        context,
        core,
        requiredText("id", maxRemoteIdLength),
        input,
        reject,
      );
    case "usageRefresh":
      return context.handlers.usageRefresh(undefined);
    case "goalAction":
      return updateRemoteGoal(context, input, reject);
    case "planDecision":
      return decideRemotePlan(context, core, input, reject);
    case "queueResume":
      return context.handlers.queueResume(undefined);
    case "queueRemove":
      return context.handlers.queueRemove({
        id: requiredText("id", maxRemoteIdLength),
      });
    case "sessionRename":
    case "setSessionStarred":
    case "sessionArchive":
    case "sessionSnooze":
      return changeRemoteSession(context, command, input, reject);
    default:
      return reject("remoteHost.unavailable");
  }
}

function changeRemoteSession(
  context: RemoteDispatchContext,
  command: RemoteSessionChange,
  input: RemoteInput,
  reject: RejectRemoteCall,
) {
  const requiredText = remoteTextReader(input, reject);
  const requiredFlag = (key: string) => {
    const flag = input?.[key];
    return typeof flag === "boolean"
      ? flag
      : reject("remoteHost.invalidValue");
  };
  const id = requiredText("id", maxRemoteIdLength);
  switch (command) {
    case "sessionRename":
      return context.handlers.sessionRename({
        id,
        title: requiredText("title", maxRemoteSessionTitleLength),
      });
    case "setSessionStarred":
      return context.handlers.setSessionStarred({
        id,
        starred: requiredFlag("starred"),
      });
    case "sessionArchive":
      return context.handlers.sessionArchive({
        id,
        archived: requiredFlag("archived"),
      });
    case "sessionSnooze":
      return snoozeRemoteSession(context, id, requiredFlag("snoozed"), input, reject);
  }
}

function snoozeRemoteSession(
  context: RemoteDispatchContext,
  id: string,
  snoozed: boolean,
  input: RemoteInput,
  reject: RejectRemoteCall,
) {
  const duration = remoteSnoozeDurations.find(
    (choice) => choice === input?.duration,
  );
  if (input?.duration !== undefined && (!snoozed || !duration))
    return reject("remoteHost.duration");
  return context.handlers.sessionSnooze(
    duration ? { id, snoozed, duration } : { id, snoozed },
  );
}

function isVisibleBackgroundSession(context: RemoteDispatchContext, id: string) {
  const { background, projects } = context.snapshot();
  const session = background.find((candidate) => candidate.id === id);
  if (!session || context.core.store.conversation(id)?.workspace.id !== session.workspaceId) return false;
  return session.workspaceId === MACHINE_WORKSPACE_ID || projects.some((project) =>
    project.workspaceId === session.workspaceId && !project.archived && !project.missing
  );
}

function openRemoteSession(
  context: RemoteDispatchContext,
  core: DesktopSession,
  id: string,
  reject: RejectRemoteCall,
) {
  if (
    !core.store
      .conversations(core.conversation.workspace.id)
      .some((row) => row.id === id) &&
    !isVisibleBackgroundSession(context, id)
  )
    return reject("remoteHost.session");
  return context.handlers.sessionOpen({ id });
}

function openSavedProject(
  context: RemoteDispatchContext,
  path: string,
  reject: RejectRemoteCall,
) {
  const isSavedProject = context
    .snapshot()
    .projects.some(
      (project) =>
        project.path === path && !project.archived && !project.missing,
    );
  if (!isSavedProject)
    return reject("remoteHost.project");
  return context.handlers.workspaceOpen({ path });
}

function answerRemotePermission(
  context: RemoteDispatchContext,
  core: DesktopSession,
  id: string,
  input: RemoteInput,
  reject: RejectRemoteCall,
) {
  if (!core.permissions.some((permission) => permission.id === id && permission.kind !== "secret"))
    return reject("remoteHost.answered");
  const answer = input?.answer as Record<string, unknown> | undefined;
  if (!isValidAnswer(answer))
    return reject("remoteHost.answer");
  return context.handlers.answerPermission({
    id,
    answer,
  });
}

function updateRemoteGoal(
  context: RemoteDispatchContext,
  input: RemoteInput,
  reject: RejectRemoteCall,
) {
  if (
    input?.action !== "pause" &&
    input?.action !== "resume" &&
    input?.action !== "remove" &&
    input?.action !== "new"
  )
    return reject("remoteHost.action");
  return context.handlers.goalAction({ action: input.action });
}

function decideRemotePlan(
  context: RemoteDispatchContext,
  core: DesktopSession,
  input: RemoteInput,
  reject: RejectRemoteCall,
) {
  const proposal = core.planProposal;
  if (core.conversation.mode !== "plan" || !proposal || input?.proposalId !== proposal.id)
    return reject("goal.planDecided");
  const mode = input.mode;
  if (mode !== "auto" && mode !== "goal" && mode !== "stay")
    return reject("remoteHost.mode");
  if (mode !== "stay" && proposal.rootId !== core.conversation.workspace.activeRootId)
    return reject("goal.planFromAnotherFolder");
  return context.handlers.planDecision({ proposalId: proposal.id, mode, execute: mode !== "stay" });
}

function validateRemoteSettings(
  context: RemoteDispatchContext,
  input: RemoteInput,
  reject: RejectRemoteCall,
): CommandInput<"configure"> {
  if (context.isWelcomeScreen)
    return reject("remoteHost.configure");
  const settings: CommandInput<"configure"> = {};
  if (input?.engine !== undefined) {
    if (typeof input.engine !== "string" || !isEngine(input.engine))
      return reject("remoteHost.agent");
    settings.engine = input.engine;
  }
  if (input?.mode !== undefined) {
    if (input.mode !== "goal" && input.mode !== "plan" && input.mode !== "auto")
      return reject("remoteHost.mode");
    settings.mode = input.mode;
  }
  if (input?.model !== undefined) {
    if (
      typeof input.model !== "string" ||
      input.model.length > maxRemoteIdLength
    )
      return reject("remoteHost.model");
    settings.model = input.model;
  }
  if (input?.effort !== undefined) {
    if (
      typeof input.effort !== "string" ||
      input.effort.length > maxRemoteEffortLength
    )
      return reject("remoteHost.effort");
    settings.effort = input.effort;
  }
  if (input?.ultracode !== undefined) {
    if (typeof input.ultracode !== "boolean")
      return reject("remoteHost.option");
    settings.ultracode = input.ultracode;
  }
  return settings;
}

async function submitRemoteMessage(
  context: RemoteDispatchContext,
  core: DesktopSession,
  text: string,
  reject: RejectRemoteCall,
) {
  if (context.isWelcomeScreen || context.pendingSettings?.core === core)
    return reject("remoteHost.connect");
  if (text.trimStart().startsWith("/"))
    return reject("remoteHost.commands");
  const writesBefore = core.store.writes;
  const queueLengthBefore = core.queuedMessages.length;
  const submitted = core.submitMessage(text, { draft: text, attachments: [] });
  if (
    core.store.writes !== writesBefore ||
    core.queuedMessages.length > queueLengthBefore
  ) {
    void submitted.catch((error) => {
      core.notice = errorMessage(error);
      core.notify();
    });
    return;
  }
  if (!(await submitted)) throw new Error(core.notice);
}

function isValidAnswerText(value: unknown) {
  return typeof value === "string" && value.length <= maxRemoteTextLength;
}

function isValidAnswer(
  answer: Record<string, unknown> | undefined,
): answer is Record<string, unknown> & CommandInput<"answerPermission">["answer"] {
  if (!answer || typeof answer.allow !== "boolean" || "secret" in answer) return false;
  if (answer.text !== undefined && !isValidAnswerText(answer.text))
    return false;
  const answers = answer.answers;
  if (answers === undefined) return true;
  return (
    !!answers &&
    typeof answers === "object" &&
    Object.values(answers).every(isValidAnswerText)
  );
}
