import type { McpSessionState } from "../../domain/mcp-status";
import { agentLabel, agentName } from "../../domain/agent-identity";
import { parseBestOfN } from "../../application/best-of-n";
import type { WorkspaceDiscovery } from "../../ports/workspace-discovery";
import type { Coordinator } from "../../application/coordinator";
import { errorMessage, isEngine, type EngineId, type Message } from "../../domain/types";
import { t } from "../../i18n/core";
import { runGoalCommand } from "./command-goal";
import { configureEffort, configureModel, configureUltracode } from "./command-models";
import { runNativeShortcut, showNativeCommands, useSkillFile } from "./command-native";
import { openMcp, showPlugins, showSkills } from "./command-resources";
import { configureAgent, configureMode } from "./command-settings";
import { openConversation, selectWorkspace, showSessions } from "./command-workspaces";
import { slashCommands, type DesktopSlashCommandName, type SlashCommandName } from "./slash-commands";

export interface Choice {
  name: string;
  description?: string;
  value: string;
  busy?: boolean;
}
export interface Modal {
  id?: string;
  replaceId?: string;
  kind?:
    | "usage"
    | "work"
    | "agent"
    | "menu"
    | "attachment"
    | "orchestrator"
    | "file";
  path?: string;
  title: string;
  text?: string;
  choices?: Choice[];
  selectedValue?: string;
  choose?: (value: string) => void | Promise<void>;
}
export interface McpSelection {
  state?: McpSessionState;
  name: string;
  origin: string;
  status: string;
  path?: string;
}

export interface CommandInterface {
  workspaceDiscovery: WorkspaceDiscovery;
  mcpActions?: (server: McpSelection) => Promise<Modal>;
  modal: (modal: Modal) => void;
  selectTask: (taskId: string) => void;
  open: (path: string, resume?: string, firstMessage?: string) => Promise<void>;
  quit: () => Promise<void>;
  login: (engine: EngineId) => Promise<void>;
  files: () => void;
}

export type LoadModal = (
  title: string,
  loadingText: string,
  buildModal: () => Promise<Omit<Modal, "title">>,
) => Promise<void>;

export type RunReportingErrors = (action: () => Promise<unknown>) => void;

export interface CommandInvocation {
  core: Coordinator;
  interfaceActions: CommandInterface;
  commandName: string;
  argumentText: string;
  loadModal: LoadModal;
  runReportingErrors: RunReportingErrors;
  findTask: (taskId: string) => Coordinator["tasks"][number];
}

type CommandHandler = (invocation: CommandInvocation) => void | Promise<void>;

const commandHandlers = {
  "/agent": configureAgent,
  "/model": configureModel,
  "/effort": configureEffort,
  "/mode": configureMode,
  "/ultracode": configureUltracode,
  "/workspace": selectWorkspace,
  "/sessions": showSessions,
  "/new": openConversation,
  "/mcp": openMcp,
  "/skills": showSkills,
  "/plugins": showPlugins,
  "/native": showNativeCommands,
  "/skill": useSkillFile,
  "/btw": null,
  "/login": loginToEngine,
  "/help": ({ interfaceActions }) =>
    interfaceActions.modal({ title: t("cmd.helpTitle"), text: helpText() }),
  "/quit": ({ interfaceActions }) => interfaceActions.quit(),
  "/usage": showUsage,
  "/goal": runGoalCommand,
  "/files": ({ interfaceActions }) => interfaceActions.files(),
  "/work": ({ interfaceActions }) =>
    interfaceActions.modal({ kind: "work", title: t("nav.work") }),
  "/agents": ({ interfaceActions }) =>
    interfaceActions.modal({ kind: "orchestrator", title: t("nav.agents") }),
  "/stop": async ({ core, argumentText, findTask }) => {
    await core.interruptTask(findTask(argumentText).id);
  },
  "/message": messageTask,
  "/diff": showTaskDiff,
  "/review": async ({ core, argumentText, findTask }) => {
    const task = findTask(argumentText);
    await core.send(t("cmd.reviewPrompt", { id: task.id }));
  },
  "/best-of-n": async ({ core, argumentText }) => {
    const comparison = parseBestOfN(argumentText);
    await core.compare(comparison.choices, comparison.prompt);
  },
  "/reconcile": reconcileWork,
  "/search": searchHistory,
  "/history": showHistory,
} satisfies Record<Exclude<SlashCommandName, DesktopSlashCommandName>, CommandHandler>
  & Record<DesktopSlashCommandName, null>;

function helpText(): string {
  const commandLines = slashCommands(true).map(({ name, argumentHint, description }) =>
    `${[name, argumentHint].filter(Boolean).join(" ")}  ${description}`,
  );
  return [...commandLines, "", t("cmd.help")].join("\n");
}

export async function command(
  core: Coordinator,
  line: string,
  interfaceActions: CommandInterface,
): Promise<void> {
  const firstSpace = line.trim().indexOf(" ");
  const commandName = firstSpace < 0 ? line.trim() : line.slice(0, firstSpace);
  const argumentText = firstSpace < 0 ? "" : line.slice(firstSpace + 1).trim();
  const handler = Object.hasOwn(commandHandlers, commandName)
    ? commandHandlers[commandName as SlashCommandName]
    : undefined;
  if (handler) return handler(buildCommandInvocation(core, interfaceActions, commandName, argumentText));
  return runNativeShortcut({ core, line, commandName, argumentText, inventory: interfaceActions.workspaceDiscovery.inventory });
}

function buildCommandInvocation(
  core: Coordinator,
  interfaceActions: CommandInterface,
  commandName: string,
  argumentText: string,
): CommandInvocation {
  const runReportingErrors = (action: () => Promise<unknown>) =>
    void action().catch((error) => {
      core.notice = errorMessage(error);
      core.notify();
    });
  const findTask = (taskId: string) => {
    const task = taskId
      ? core.tasks.find((candidate) => candidate.id === taskId || candidate.id.startsWith(taskId))
      : undefined;
    if (!task)
      throw new Error(
        taskId ? t("core.taskNotFound") : t("cmd.useId", { command: commandName }),
      );
    return task;
  };
  const loadModal: LoadModal = async (
    title: string,
    loadingText: string,
    buildModal: () => Promise<Omit<Modal, "title">>,
  ) => {
    const id = crypto.randomUUID();
    interfaceActions.modal({ id, title, text: loadingText });
    try {
      const content = await buildModal();
      interfaceActions.modal({ ...content, id, replaceId: id, title });
    } catch (error) {
      interfaceActions.modal({
        id,
        replaceId: id,
        title,
        text: `${errorMessage(error)}\n\n${t("cmd.retry")}`,
      });
      throw error;
    }
  };
  return { core, interfaceActions, commandName, argumentText, loadModal, runReportingErrors, findTask };
}

async function loginToEngine({ core, argumentText, interfaceActions }: CommandInvocation) {
  const engine = argumentText || core.conversation.engine;
  if (!isEngine(engine)) throw new Error(t("cmd.chooseEngine"));
  await interfaceActions.login(engine);
}

async function showUsage({ core, argumentText, interfaceActions }: CommandInvocation) {
  if (argumentText && argumentText !== "refresh") throw new Error(t("cmd.usageUsage"));
  interfaceActions.modal({
    title: t("cmd.usageTitle"),
    kind: "usage",
  });
  await core.refreshUsage();
}

function messageTask({ core, argumentText }: CommandInvocation) {
  const separator = argumentText.indexOf(" ");
  if (separator < 0) throw new Error(t("cmd.messageUsage"));
  const taskPrefix = argumentText.slice(0, separator);
  const target = core.tasks.find((candidate) => candidate.id.startsWith(taskPrefix))?.id || taskPrefix;
  core.message(core.main.id, target, argumentText.slice(separator + 1), "user");
}

function showTaskDiff({ argumentText, findTask, interfaceActions }: CommandInvocation) {
  const task = findTask(argumentText);
  interfaceActions.selectTask(task.id);
  interfaceActions.modal({
    title: `Diff · ${agentLabel(task)}`,
    text: task.changeSet?.patch || task.error || t("core.diffUnavailable"),
  });
}

async function reconcileWork({ core, argumentText, interfaceActions }: CommandInvocation) {
  if (argumentText === "confirm") {
    await core.acknowledgeReconciliation();
    return;
  }
  const report = await core.reconcile();
  interfaceActions.modal({
    title: t("cmd.reconcileTitle"),
    text: report === undefined ? t("cmd.nothingToReconcile") : `${report}\n\n${reconcileGuidance(core)}`,
  });
}

function reconcileGuidance(core: Coordinator): string {
  return t(core.main.state === "unknown" ? "cmd.reconcileText" : "cmd.reconcileIdleText");
}

const roleLabels = {
  user: "cmd.roleUser",
  assistant: "cmd.roleAssistant",
  system: "cmd.roleSystem",
  tool: "tool.generic",
  reasoning: "cmd.roleReasoning",
  activity: "cmd.roleActivity",
} as const;

type TranscriptMessage = Pick<Message, "id" | "role" | "text" | "sender" | "engine">;

function transcriptEntry(core: Coordinator, message: TranscriptMessage): string {
  const isAgentSpeaking = message.role !== "user" && message.role !== "system";
  const engine = message.sender?.engine ?? message.engine;
  const speaker = isAgentSpeaking && engine ? core.engineName(engine) : undefined;
  const sender = isAgentSpeaking && message.sender ? agentName(message.sender) : undefined;
  const header = [t(roleLabels[message.role]), sender, speaker].filter(Boolean).join(" · ");
  return `[${message.id}] ${header}\n${message.text}`;
}

function searchHistory({ core, argumentText, interfaceActions }: CommandInvocation) {
  if (!argumentText) throw new Error(t("cmd.searchUsage"));
  const rows = core.store.search(core.conversation.id, argumentText);
  interfaceActions.modal({
    title: t("cmd.searchTitle", { query: argumentText }),
    text: rows.length
      ? rows
          .map((message) => transcriptEntry(core, message))
          .join("\n\n")
      : t("cmd.searchEmpty"),
  });
}

function showHistory({ core, argumentText, interfaceActions }: CommandInvocation) {
  const before = argumentText ? Number(argumentText) : Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(before) || before < 1)
    throw new Error(t("cmd.historyUsage"));
  const rows = core.store.messages(core.conversation.id, 200, { before });
  interfaceActions.modal({
    title: t("cmd.historyTitle"),
    text: rows.length
      ? rows
          .map((message) => transcriptEntry(core, message))
          .join("\n\n")
      : t("cmd.historyEmpty"),
  });
}
