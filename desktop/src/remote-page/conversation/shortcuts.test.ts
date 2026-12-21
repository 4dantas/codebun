import { expect, test } from "bun:test";
import { composerShortcut, firstQueuedRequest } from "./shortcuts";
import { appendQuote } from "./draft";
import { matchingMessageIds } from "./thread-search";
import { groupThreadRows } from "./activity-steps";

const enter = { key: "Enter", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false };

test("Enter sends on desktop, preserving mobile line breaks, IME composition and Shift+Enter", () => {
  expect(composerShortcut(enter, true)).toBe("send");
  expect(composerShortcut(enter, false)).toBeUndefined();
  expect(composerShortcut({ ...enter, shiftKey: true }, true)).toBeUndefined();
  expect(composerShortcut({ ...enter, isComposing: true, ctrlKey: true }, true)).toBeUndefined();
  expect(composerShortcut({ ...enter, metaKey: true }, false)).toBe("prioritize");
  expect(composerShortcut({ ...enter, ctrlKey: true }, true)).toBe("prioritize");
});

test("priority send targets only the first queued request of a running turn", () => {
  const principal = { id: "agent", engine: "codex", busy: true, state: "running", startedAt: 42 } as const;
  const queue = [{ id: "first", text: "first" }, { id: "next", text: "next" }];
  expect(firstQueuedRequest({ principal, queue })).toEqual({ id: "first", startedAt: 42 });
  expect(firstQueuedRequest({ principal, queue: [] })).toBeUndefined();
  expect(firstQueuedRequest({ principal: { ...principal, startedAt: undefined }, queue })).toBeUndefined();
  expect(firstQueuedRequest({ principal: { ...principal, state: "cancelling" }, queue })).toBeUndefined();
});

test("quoting preserves the existing draft and prefixes every line, including slash commands", () => {
  expect(appendQuote("Existing", "First\n\n/command")).toBe("Existing\n\n> First\n> \n> /command\n\n");
  expect(appendQuote("", "Selected")).toBe("> Selected\n\n");
});

test("search ignores accents, hidden rows and activity metadata, returning one match per visible message", () => {
  const items = groupThreadRows((["user", "reasoning", "assistant", "activity"] as const).map((role, index) => ({
    role, id: index + 1, actorId: "agent", conversationId: "chat", recordedAt: "",
    text: role === "activity" ? '{"title":"ação"}' : "Uma ação e outra ação",
  })), false);
  expect(matchingMessageIds(items, " ACAO ")).toEqual([1, 3]);
  expect(matchingMessageIds(items, "   ")).toEqual([]);
  expect(matchingMessageIds(items, "different")).toEqual([]);
});
