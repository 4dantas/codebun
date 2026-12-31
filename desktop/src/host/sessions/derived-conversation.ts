import { machineWorkspace } from "./machine-workspace";
import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { randomUUID } from "node:crypto";
import { automaticModelKey } from "../../../../src/application/models";
import { exactModelKey } from "../../../../src/application/model-succession";
import type {
  Attachment,
  Conversation,
  Message,
} from "../../../../src/domain/types";
import type { Locale, Vars } from "../../../../src/i18n";
import { textIn, type CoreKey } from "../../../../src/i18n/core";
import type { Store } from "../../../../src/adapters/storage/store";
import type { Commands } from "../../contracts/protocol";

type DerivedKey =
  Extract<CoreKey, `derived.${string}`> extends `derived.${infer Key}`
    ? Key
    : never;
export const derivedT = (locale: Locale, key: DerivedKey, vars?: Vars) =>
  textIn(locale, `derived.${key}`, vars);

type DeriveInput = Parameters<Commands["sessionDerive"]>[0];
const visibleText = (row: Message) =>
  row.role === "user" ||
  row.role === "assistant" ||
  ((row.role === "system" || row.role === "tool") && !!row.sender);
const isAttachment = (candidate: unknown): candidate is Attachment => {
  if (!candidate || typeof candidate !== "object") return false;
  const attachment = candidate as Partial<Attachment>;
  return (
    typeof attachment.id === "string" &&
    typeof attachment.name === "string" &&
    ((attachment.kind === "text" && typeof attachment.text === "string") ||
      (attachment.kind === "file" && typeof attachment.path === "string"))
  );
};

function findCutoffMessage(
  history: Message[],
  input: DeriveInput,
  { locale, shouldDuplicate }: { locale: Locale; shouldDuplicate: boolean },
) {
  const missing = () => new Error(textIn(locale, "derived.missing"));
  if (shouldDuplicate) return history.findLast(visibleText) ?? { id: 0 };
  if (!Number.isSafeInteger(input.messageId) || input.messageId <= 0)
    throw missing();
  const cutoffMessage = history.find((row) => row.id === input.messageId);
  if (!cutoffMessage || !visibleText(cutoffMessage)) throw missing();
  return cutoffMessage;
}

function requireValidDraft({ draft }: DeriveInput, locale: Locale) {
  if (
    draft &&
    (typeof draft.text !== "string" ||
      !Array.isArray(draft.attachments) ||
      !draft.attachments.every(isAttachment))
  )
    throw new Error(textIn(locale, "derived.invalidDraft"));
}

function deriveFrom(store: Store, source: Conversation, title: string): Conversation {
  return {
    id: randomUUID(),
    workspace: source.workspace.id === MACHINE_WORKSPACE_ID
      ? machineWorkspace(store.path)
      : structuredClone(source.workspace),
    title,
    engine: source.engine,
    mode: source.mode,
    model: source.model,
    effort: source.effort,
    ultracode: source.ultracode,
    availability: source.availability && structuredClone(source.availability),
    generation: 0,
    createdAt: new Date().toISOString(),
  };
}

function historyContext(
  messages: Message[],
  { name, header }: { name: string; header: string },
): Attachment {
  const transcript = messages.map(({ id, role, text, sender, recordedAt }) => ({
    id,
    role,
    text,
    sender,
    at: recordedAt,
  }));
  return {
    id: randomUUID(),
    kind: "text",
    name,
    text: `${header}\n\n${JSON.stringify(transcript, null, 2)}`,
  };
}

interface DerivedRecords {
  source: Conversation;
  conversation: Conversation;
  historyAttachment: Attachment;
}

function copyModelPins(store: Store, source: Conversation, conversation: Conversation) {
  for (const modelKey of [automaticModelKey, exactModelKey]) {
    const pinned = store.preference(modelKey(source.id));
    if (pinned && pinned === source.model)
      store.setPreference(modelKey(conversation.id), pinned);
  }
}

function saveDerivedConversation(
  store: Store,
  { source, conversation, historyAttachment }: DerivedRecords,
  { input, shouldDuplicate }: { input: DeriveInput; shouldDuplicate: boolean },
) {
  const folder = shouldDuplicate
    ? store.folderOf(source.workspace.id).get(source.id)
    : undefined;
  if (input.draft) {
    store.setPreference(`draft:${source.id}`, input.draft.text);
    store.setPreference(
      `attachments:${source.id}`,
      JSON.stringify(input.draft.attachments),
    );
  }
  store.saveConversation(conversation);
  copyModelPins(store, source, conversation);
  if (folder) store.moveSession(conversation.id, folder);
  store.setPreference(`draft:${conversation.id}`, "");
  store.setPreference(
    `attachments:${conversation.id}`,
    JSON.stringify([historyAttachment]),
  );
}

export function createDerivedConversation(
  store: Store,
  source: Conversation,
  input: DeriveInput,
  { locale, shouldDuplicate = false }: { locale: Locale; shouldDuplicate?: boolean },
): Conversation {
  const translate = (key: CoreKey, vars?: Vars) => textIn(locale, key, vars);
  if (source.id !== input.conversationId)
    throw new Error(translate("derived.stale"));
  const history = store.transcript(source.id, -1);
  const cutoffMessage = findCutoffMessage(history, input, { locale, shouldDuplicate });
  requireValidDraft(input, locale);
  const messages = history.filter(
    (row) => row.id <= cutoffMessage.id && visibleText(row),
  );
  const conversation = deriveFrom(store, source, translate(shouldDuplicate ? "derived.copyTitle" : "derived.title", {
    title: source.title,
  }));
  const historyAttachment = historyContext(messages, {
    name: translate("derived.context", { title: source.title }),
    header: translate("derived.header", { id: source.id, messageId: cutoffMessage.id }),
  });
  store.db
    .transaction(() => saveDerivedConversation(store, { source, conversation, historyAttachment }, { input, shouldDuplicate }))
    .immediate();
  return conversation;
}
