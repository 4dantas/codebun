import type { Attachment } from "../domain/types";
import type { Preferences } from "../ports/persistence";

function sentAttachmentsKey(conversationId: string) {
  return `sent-attachments:${conversationId}`;
}

export function readSentAttachments(store: Preferences, conversationId: string): string[] {
  return JSON.parse(store.preference(sentAttachmentsKey(conversationId)) ?? "[]");
}

export function rememberSentAttachments(
  store: Preferences,
  conversationId: string,
  attachments: Attachment[] = [],
) {
  const sent = attachments.flatMap((attachment) => attachment.kind === "file" ? attachment.path : []);
  if (!sent.length) return;
  const paths = new Set([...readSentAttachments(store, conversationId), ...sent]);
  store.setPreference(sentAttachmentsKey(conversationId), JSON.stringify([...paths]));
}
