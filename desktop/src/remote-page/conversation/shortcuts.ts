import type { Snapshot } from "../../contracts/protocol";

type SubmitKey = Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "metaKey" | "ctrlKey" | "isComposing">;

export function composerShortcut(event: SubmitKey, desktopKeyboard: boolean) {
  if (event.key !== "Enter" || event.isComposing || event.shiftKey || event.altKey) return;
  if (event.ctrlKey || event.metaKey) return "prioritize";
  if (desktopKeyboard) return "send";
}

export function firstQueuedRequest({ principal, queue }: Pick<Snapshot, "principal" | "queue">) {
  if (!principal.busy || principal.state !== "running" || principal.startedAt === undefined || !queue[0]) return;
  return { id: queue[0].id, startedAt: principal.startedAt };
}
