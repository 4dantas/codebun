import {
  errorMessage,
  isEngine,
  type RootFolder,
} from "../../../../src/domain/types";
import type { DesktopSession } from "../ports/session-port";
import type { CommandInput, Snapshot } from "../../contracts/protocol";
import {
  maxRemoteSessionTitleLength,
  remoteSnoozeDurations,
  type RemoteCommand,
  type RemoteRequest,
  type RemoteState,
} from "../../contracts/remote";
import type { Handlers } from "../ports/host-ports";

export interface RemoteDispatchContext {
  readonly swapQueue: Promise<unknown>;
  readonly core: DesktopSession;
  readonly locale: "pt" | "en";
  readonly stopping: boolean;
  snapshot: () => Snapshot;
  readonly handlers: Handlers;
  readonly swapsInProgress: number;
  readonly isWelcomeScreen: boolean;
  readonly pendingSettings:
    { core: DesktopSession; settings: CommandInput<"configure"> } | undefined;
  project: (id?: string) => RootFolder;
}

const maxRemoteTextLength = 16000;
const maxRemoteIdLength = 200;
const maxRemoteEffortLength = 64;
const maxRemotePathLength = 4096;

type RejectRemoteCall = (portuguese: string, english: string) => never;

export async function remoteCall(
  context: RemoteDispatchContext,
  request: RemoteRequest,
): Promise<unknown> {
  await context.swapQueue;
  const core = context.core;
  const isPortuguese = context.locale === "pt";
  const reject = (portuguese: string, english: string): never => {
    throw new Error(isPortuguese ? portuguese : english);
  };
  if (context.stopping)
    return reject("Conexão encerrada.", "Connection closed.");
  if (request.name === "ready") return remoteReady(context, core);
  if (request.name === "sessions") return context.handlers.sessions(undefined);
  if (request.name === "models") return context.handlers.models(undefined);
  if (
    request.conversationId !== core.conversation.id ||
    request.rootId !== core.conversation.workspace.activeRootId ||
    context.swapsInProgress ||
    core.switching
  )
    return reject(
      "A sessão ou o projeto mudou. Aguarde a atualização e tente novamente.",
      "The session or project changed. Wait for the update and try again.",
    );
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
): RemoteState {
  const snapshot = context.snapshot();
  return {
    snapshot: {
      ...snapshot,
      permissions: snapshot.permissions.filter((permission) => permission.kind !== "secret"),
      draft: { text: "", attachments: [] },
    },
    transcript: {
      conversationId: core.conversation.id,
      reset: true,
      rows: core.messages(),
    },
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
      return reject("Valor inválido.", "Invalid value.");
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
    case "taskDetail":
      return context.handlers.taskDetail({
        id: requiredText("id", maxRemoteIdLength),
      });
    case "taskStop":
      return context.handlers.taskStop({
        id: requiredText("id", maxRemoteIdLength),
      });
    case "taskMessage":
      return context.handlers.taskMessage({
        id: requiredText("id", maxRemoteIdLength),
        text: requiredText("text"),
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
      return reject(
        "Comando indisponível remotamente.",
        "Command unavailable remotely.",
      );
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
      : reject("Valor inválido.", "Invalid value.");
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
    return reject("Prazo inválido.", "Invalid duration.");
  return context.handlers.sessionSnooze(
    duration ? { id, snoozed, duration } : { id, snoozed },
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
      .some((row) => row.id === id)
  )
    return reject(
      "Sessão indisponível neste projeto.",
      "Session unavailable in this project.",
    );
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
    return reject("Projeto indisponível.", "Project unavailable.");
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
    return reject("Solicitação já respondida.", "Request already answered.");
  const answer = input?.answer as Record<string, unknown> | undefined;
  if (!isValidAnswer(answer))
    return reject("Resposta inválida.", "Invalid answer.");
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
    return reject("Ação inválida.", "Invalid action.");
  return context.handlers.goalAction({ action: input.action });
}

function validateRemoteSettings(
  context: RemoteDispatchContext,
  input: RemoteInput,
  reject: RejectRemoteCall,
): CommandInput<"configure"> {
  if (context.isWelcomeScreen)
    return reject(
      "Abra um projeto no computador antes de configurar.",
      "Open a project on the computer before configuring.",
    );
  const settings: CommandInput<"configure"> = {};
  if (input?.engine !== undefined) {
    if (typeof input.engine !== "string" || !isEngine(input.engine))
      return reject("Agente inválido.", "Invalid agent.");
    settings.engine = input.engine;
  }
  if (input?.mode !== undefined) {
    if (input.mode !== "goal" && input.mode !== "plan" && input.mode !== "auto")
      return reject("Modo inválido.", "Invalid mode.");
    settings.mode = input.mode;
  }
  if (input?.model !== undefined) {
    if (
      typeof input.model !== "string" ||
      input.model.length > maxRemoteIdLength
    )
      return reject("Modelo inválido.", "Invalid model.");
    settings.model = input.model;
  }
  if (input?.effort !== undefined) {
    if (
      typeof input.effort !== "string" ||
      input.effort.length > maxRemoteEffortLength
    )
      return reject("Esforço inválido.", "Invalid effort.");
    settings.effort = input.effort;
  }
  if (input?.ultracode !== undefined) {
    if (typeof input.ultracode !== "boolean")
      return reject("Opção inválida.", "Invalid option.");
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
    return reject(
      "Abra um projeto no computador e aguarde a conexão do agente.",
      "Open a project on the computer and wait for the agent to connect.",
    );
  if (text.trimStart().startsWith("/"))
    return reject(
      "Comandos de configuração estão disponíveis no computador.",
      "Configuration commands are available on the computer.",
    );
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
