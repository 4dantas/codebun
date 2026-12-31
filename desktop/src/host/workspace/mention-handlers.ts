import { randomUUID } from "node:crypto";
import { t } from "../../../../src/i18n/core";
import { executionPolicy, listMachines } from "../execution/preferences";
import { terminalScope } from "../sessions/machine-workspace";
import {
  conversationMentionText,
  machineMentionSources,
  machineMentionText,
  mentionAttachment,
  terminalMentionText,
} from "./mentions";
import type { DocumentHandlers, WorkspaceFilesHost } from "./workspace-host";

type MentionHost = Pick<WorkspaceFilesHost, "core" | "terminals">;

function isMentionableTerminal(terminal: { kind: string }) {
  return terminal.kind === "shell" || terminal.kind === "command";
}

function mentionableTerminals(host: MentionHost) {
  return host
    .terminals()
    .list(terminalScope(host.core().conversation.workspace))
    .filter((candidate) => isMentionableTerminal(candidate));
}

function readMachineMention(host: MentionHost, id: string | undefined) {
  const machine = listMachines().find((candidate) => candidate.id === id);
  if (!machine) throw new Error(t("mentions.machineGone"));
  return machineMentionText(machine, executionPolicy(host.core()));
}

function readTerminalMention(host: MentionHost, id: string | undefined) {
  const terminal = mentionableTerminals(host).find((candidate) => candidate.id === id);
  if (!terminal) throw new Error(t("mentions.terminalGone"));
  return terminalMentionText(terminal.title, host.terminals().attach(terminal.id));
}

function readSessionMention(host: MentionHost, id: string | undefined) {
  const { store, conversation } = host.core();
  const session = store
    .conversations(conversation.workspace.id)
    .find((session) => session.id === id);
  if (!session) throw new Error(t("mentions.sessionGone"));
  return conversationMentionText(
    session.title,
    store.messages(session.id, 60, { excludeCalls: true }),
  );
}

export function mentionHandlers(host: MentionHost) {
  return {
    mentionSources: () => {
      const { store, conversation } = host.core();
      return {
        machines: machineMentionSources(listMachines()),
        terminals: mentionableTerminals(host).map(({ id, title }) => ({ id, title })),
        sessions: store
          .conversations(conversation.workspace.id)
          .filter((session) => session.id !== conversation.id)
          .slice(0, 12)
          .map(({ id, title }) => ({ id, title })),
      };
    },
    mentionRead: async ({ kind, id }) => {
      const read = kind === "machine" ? readMachineMention : kind === "terminal" ? readTerminalMention : readSessionMention;
      return mentionAttachment(randomUUID(), kind, read(host, id));
    },
  } satisfies Partial<DocumentHandlers>;
}
