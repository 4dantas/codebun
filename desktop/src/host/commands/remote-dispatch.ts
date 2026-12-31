import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { textIn, type CoreKey } from "../../../../src/i18n/core";
import type { Locale } from "../../../../src/i18n";
import { errorMessage, type RootFolder } from "../../../../src/domain/types";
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
import { visiblePrompt } from "../sessions/message-mentions";
import { maxRemoteIdLength, type RejectRemoteCall, type RemoteInput, validateRemoteSettings } from "./remote-input";
import { needsThisComputer, isValidAnswer } from "./remote-answers";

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
const maxRemotePathLength = 4096;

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
  const input = request.input as RemoteInput;
  return dispatchRemoteCommand({ context, core, input, reject }, request.name);
}
type RemoteSessionChange = Extract<
  RemoteCommand,
  "sessionRename" | "setSessionStarred" | "sessionArchive" | "sessionSnooze"
>;
type RequiredRemoteText = (key: string, maxLength?: number) => string;

interface RemoteCall {
  context: RemoteDispatchContext;
  core: DesktopSession;
  input: RemoteInput;
  reject: RejectRemoteCall;
}

type RemoteCommandHandler = (call: RemoteCall, command: RemoteCommand) => unknown;

function remoteReady(
  context: RemoteDispatchContext,
  core: DesktopSession,
  request: RemoteRequest,
): RemoteState {
  const snapshot = context.snapshot();
  const goal = summarizeRemoteGoal(snapshot.goal);
  return {
    snapshot: {
      ...snapshot,
      conversation: { ...snapshot.conversation, goal },
      goal,
      projectSpaces: undefined,
      execution: undefined,
      autopilotScreens: [],
      autopilotSetup: undefined,
      computerControl: undefined,
      sideConversation: undefined,
      terminals: [],
      loginRequests: [],
      queue: (snapshot.queue ?? []).map(summarizeRemoteQueueEntry),
      tasks: (snapshot.tasks ?? []).map(summarizeRemoteTask),
      permissions: snapshot.permissions.filter((permission) => !needsThisComputer(permission)),
      draft: { text: "", attachments: [] },
    },
    ...readRemoteTranscript(context, core, request),
  };
}

function summarizeRemoteGoal(goal: Snapshot["goal"]) {
  if (!goal) return;
  const { mentionRanges, checks, ...summary } = goal;
  return { ...summary, checks: checks?.map(({ output, ...check }) => check) };
}

function summarizeRemoteQueueEntry(message: Snapshot["queue"][number]) {
  const { id, draft, attachments } = message;
  const names = attachments?.map((attachment) => attachment.name).join(", ");
  const text = draft?.trim() || names || visiblePrompt(message);
  return { id, text, draft };
}

function summarizeRemoteTask(source: Snapshot["tasks"][number]) {
  const { recoveryId, recoveryTarget, recoveryDigest, sshDirectory, remoteChecks, ...task } = source;
  const { changeSet, review, outcome } = task;
  return {
    ...task,
    ...(changeSet && { changeSet: {
      ...changeSet,
      evidence: changeSet.evidence?.map((path) => path.split(/[\\/]/).at(-1)!),
      finishChecks: undefined,
      setupLog: undefined,
      worktreeFinishLog: undefined,
    } }),
    ...(review && { review: { ...review, delta: undefined } }),
    ...(outcome && { outcome: { ...outcome, checks: outcome.checks?.map(({ output, ...check }) => check) } }),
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

function requiredId({ input, reject }: RemoteCall, key = "id") {
  return remoteTextReader(input, reject)(key, maxRemoteIdLength);
}

const sessionCommandHandlers: Partial<Record<RemoteCommand, RemoteCommandHandler>> = {
  sessionNew: ({ context }) => context.handlers.sessionNew(undefined),
  sessionOpen: (call) => openRemoteSession(call, requiredId(call)),
  rootSelect: (call) => {
    const id = requiredId(call);
    call.context.project(id);
    return call.context.handlers.rootSelect({ id });
  },
  workspaceOpen: ({ context, input, reject }) =>
    openSavedProject(
      context,
      remoteTextReader(input, reject)("path", maxRemotePathLength),
      reject,
    ),
  sessionRename: (call, command) => changeRemoteSession(call, command as RemoteSessionChange),
  setSessionStarred: (call, command) => changeRemoteSession(call, command as RemoteSessionChange),
  sessionArchive: (call, command) => changeRemoteSession(call, command as RemoteSessionChange),
  sessionSnooze: (call, command) => changeRemoteSession(call, command as RemoteSessionChange),
};

const turnCommandHandlers: Partial<Record<RemoteCommand, RemoteCommandHandler>> = {
  configure: ({ context, input, reject }) =>
    context.handlers.configure(validateRemoteSettings(context, input, reject)),
  submit: ({ context, core, input, reject }) =>
    submitRemoteMessage(context, core, remoteTextReader(input, reject)("text"), reject),
  steer: (call) => {
    requireSteerableTurn(call);
    return steerRemoteTurn(call);
  },
  queueSendNow: (call) => {
    requireSteerableTurn(call);
    return call.context.handlers.queueSendNow({ id: requiredId(call) });
  },
  stopSessionWork: ({ core }) => core.stopMain(),
  taskStop: (call) => call.context.handlers.taskStop({ id: requiredId(call) }),
  answerPermission: (call) => answerRemotePermission(call, requiredId(call)),
  usageRefresh: ({ context }) => context.handlers.usageRefresh(undefined),
  goalAction: ({ context, input, reject }) => updateRemoteGoal(context, input, reject),
  planDecision: ({ context, core, input, reject }) =>
    decideRemotePlan(context, core, input, reject),
  queueResume: ({ context }) => context.handlers.queueResume(undefined),
  queueRemove: (call) => call.context.handlers.queueRemove({ id: requiredId(call) }),
};

const remoteCommandHandlers = { ...turnCommandHandlers, ...sessionCommandHandlers };

function dispatchRemoteCommand(call: RemoteCall, command: RemoteCommand): unknown {
  const handler = Object.hasOwn(remoteCommandHandlers, command)
    ? remoteCommandHandlers[command]
    : undefined;
  return handler ? handler(call, command) : call.reject("remoteHost.unavailable");
}

function requireSteerableTurn({ context, core, input, reject }: RemoteCall) {
  if (context.isWelcomeScreen || context.pendingSettings?.core === core || !isCurrentTurn(core, input))
    reject("remoteHost.turnChanged");
}

function isCurrentTurn(core: DesktopSession, input: RemoteInput) {
  const { busy, state, startedAt } = core.main;
  if (!busy || state !== "running") return false;
  return typeof input?.startedAt === "number" && input.startedAt === startedAt;
}

function steerRemoteTurn({ core, input, reject }: RemoteCall) {
  const text = remoteTextReader(input, reject)("text");
  if (!core.main.session?.steer || text.trimStart().startsWith("/"))
    return reject("remoteHost.queue");
  return core.steer(text);
}

function changeRemoteSession(
  { context, input, reject }: RemoteCall,
  command: RemoteSessionChange,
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
      return snoozeRemoteSession({ context, input, reject }, { id, snoozed: requiredFlag("snoozed") });
  }
}

function snoozeRemoteSession(
  { context, input, reject }: Omit<RemoteCall, "core">,
  { id, snoozed }: { id: string; snoozed: boolean },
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
  { context, core, reject }: RemoteCall,
  id: string,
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
  { context, core, input, reject }: RemoteCall,
  id: string,
) {
  if (!core.permissions.some((permission) => permission.id === id && !needsThisComputer(permission)))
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
