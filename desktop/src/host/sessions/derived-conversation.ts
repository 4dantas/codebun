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

export function createDerivedConversation(
  store: Store,
  source: Conversation,
  input: DeriveInput,
  locale: Locale,
  shouldDuplicate = false,
): Conversation {
  const translate = (key: CoreKey, vars?: Vars) => textIn(locale, key, vars);
  if (source.id !== input.conversationId)
    throw new Error(translate("derived.stale"));
  if (
    !shouldDuplicate &&
    (!Number.isSafeInteger(input.messageId) || input.messageId <= 0)
  )
    throw new Error(translate("derived.missing"));
  const history = store.transcript(source.id, -1);
  const cutoffMessage = shouldDuplicate
    ? (history.findLast(visibleText) ?? { id: 0 })
    : history.find((row) => row.id === input.messageId);
  if (
    !cutoffMessage ||
    (!shouldDuplicate && !visibleText(cutoffMessage as Message))
  )
    throw new Error(translate("derived.missing"));
  if (
    input.draft &&
    (typeof input.draft.text !== "string" ||
      !Array.isArray(input.draft.attachments) ||
      !input.draft.attachments.every(isAttachment))
  )
    throw new Error(translate("derived.invalidDraft"));
  const messages = history.filter(
    (row) => row.id <= cutoffMessage.id && visibleText(row),
  );
  const conversation: Conversation = {
    id: randomUUID(),
    workspace: source.workspace.id === MACHINE_WORKSPACE_ID
      ? machineWorkspace(store.path)
      : structuredClone(source.workspace),
    title: translate(shouldDuplicate ? "derived.copyTitle" : "derived.title", {
      title: source.title,
    }),
    engine: source.engine,
    mode: source.mode,
    model: source.model,
    effort: source.effort,
    ultracode: source.ultracode,
    availability: source.availability && structuredClone(source.availability),
    generation: 0,
    createdAt: new Date().toISOString(),
  };
  const historyAttachment: Attachment = {
    id: randomUUID(),
    kind: "text",
    name: translate("derived.context", { title: source.title }),
    text: `${translate("derived.header", { id: source.id, messageId: cutoffMessage.id })}\n\n${JSON.stringify(
      messages.map(({ id, role, text, sender, recordedAt }) => ({
        id,
        role,
        text,
        sender,
        at: recordedAt,
      })),
      null,
      2,
    )}`,
  };
  store.db
    .transaction(() => {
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
      const automatic = store.preference(automaticModelKey(source.id));
      if (automatic && automatic === source.model)
        store.setPreference(automaticModelKey(conversation.id), automatic);
      const exact = store.preference(exactModelKey(source.id));
      if (exact && exact === source.model)
        store.setPreference(exactModelKey(conversation.id), exact);
      if (folder) store.moveSession(conversation.id, folder);
      store.setPreference(`draft:${conversation.id}`, "");
      store.setPreference(
        `attachments:${conversation.id}`,
        JSON.stringify([historyAttachment]),
      );
    })
    .immediate();
  return conversation;
}
