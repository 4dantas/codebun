import { useEffect, type RefObject } from "react";
import { isMessageJump } from "../shell/keyboard-shortcuts";

function jumpToAdjacentMessage(thread: HTMLElement, event: KeyboardEvent) {
  const messages = [...thread.querySelectorAll<HTMLElement>(".remote-bubble, .remote-reply")];
  const top = thread.getBoundingClientRect().top + Number.parseFloat(getComputedStyle(thread).paddingTop);
  const previous = event.key === "PageUp";
  const destination = previous
    ? messages.findLast((message) => message.getBoundingClientRect().top < top - 1)
    : messages.find((message) => message.getBoundingClientRect().top > top + 1);
  event.preventDefault();
  thread.scrollTop = destination
    ? thread.scrollTop + destination.getBoundingClientRect().top - top
    : previous ? 0 : thread.scrollHeight;
}

export function useMessageShortcuts(end: RefObject<HTMLElement | null>, shown: boolean) {
  useEffect(() => {
    if (!shown) return;
    const jumpToMessage = (event: KeyboardEvent) => {
      if (!isMessageJump(event)) return;
      const thread = end.current?.parentElement;
      if (!thread) return;
      jumpToAdjacentMessage(thread, event);
    };
    window.addEventListener("keydown", jumpToMessage);
    return () => window.removeEventListener("keydown", jumpToMessage);
  }, [end, shown]);
}
