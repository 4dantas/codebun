import type { Attachment } from "../../../../src/domain/types";
import type { DesktopSession } from "../ports/session-port";
import type { HostOptions } from "../ports/host-ports";
import { readDraftAttachments } from "../sessions/session-snapshot";

interface ReturnedDraft {
  text: string;
  attachments: Attachment[];
}

export function returnDraftTo<Session extends DesktopSession>(
  destination: Session,
  { core, options }: { readonly core: Session; readonly options: Pick<HostOptions, "emit"> },
  returned: ReturnedDraft,
): void {
  if (destination === core) return options.emit("restoreDraft", returned);
  const { store } = core;
  const draftKey = `draft:${destination.conversation.id}`;
  const attachmentsKey = `attachments:${destination.conversation.id}`;
  const saved = store.preference(draftKey) ?? "";
  const savedAttachments = readDraftAttachments(store.preference(attachmentsKey));
  const missingAttachments = returned.attachments.filter(({ id }) => !savedAttachments.some((held) => held.id === id));
  const texts = [saved, returned.text === saved ? "" : returned.text];
  store.setPreference(draftKey, texts.filter(Boolean).join("\n\n"));
  store.setPreference(attachmentsKey, JSON.stringify([...savedAttachments, ...missingAttachments]));
}
