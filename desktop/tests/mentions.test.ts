import { expect, test } from "bun:test";
import type { Message } from "../../src/domain/types";
import {
  clipMentionText,
  mentionLimits,
  stripTerminalControlCodes,
  conversationMentionText,
  terminalMentionText,
} from "../src/host/workspace/mentions";

const row = (id: number, role: Message["role"], text: string) =>
  ({ id, conversationId: "c", actorId: "a", role, text, recordedAt: "" }) as Message;

test("terminal output loses colour and cursor sequences and keeps the tail, saying so", () => {
  const esc = String.fromCharCode(27);
  expect(stripTerminalControlCodes(`${esc}[31mred${esc}[0m\rdone\r\n${esc}]0;title${String.fromCharCode(7)}x`)).toBe("red\ndone\nx");
  const text = terminalMentionText("build", `${"a".repeat(mentionLimits.textCharacters)}END`);
  expect(text).toStartWith("Terminal output: build\n\n[truncated: only the last 60000 of 60003 characters]");
  expect(text).toEndWith("aaaEND");
});

test("clip leaves short text alone and cuts from the requested side", () => {
  expect(clipMentionText("abc", 5, "head")).toBe("abc");
  expect(clipMentionText("abcdef", 2, "head")).toBe("ab\n[truncated: only the first 2 of 6 characters]");
  expect(clipMentionText("abcdef", 2, "tail")).toBe("[truncated: only the last 2 of 6 characters]\nef");
});

test("a conversation brings its title and the last messages of the people, nothing else", () => {
  const rows = [
    row(1, "user", "old"),
    row(2, "activity", "{}"),
    ...Array.from({ length: 12 }, (_, i) => row(i + 3, i % 2 ? "assistant" : "user", `m${i}`)),
    row(20, "reasoning", "thinking"),
  ];
  const text = conversationMentionText("Cart", rows);
  expect(text).toStartWith("Conversation: Cart\n\nUser:\nm0");
  expect(text).not.toContain("old");
  expect(text).not.toContain("thinking");
  expect(text).toContain("Assistant:\nm11");
  expect(conversationMentionText("Empty", [])).toContain("(no messages)");
  expect(conversationMentionText("Long", [row(1, "user", "x".repeat(5000))])).toContain("[truncated: only the first 2000 of 5000");
});
