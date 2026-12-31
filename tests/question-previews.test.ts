import { expect, test } from "bun:test";
import { z } from "zod";
import { registerConversationTools } from "../src/adapters/mcp/bridge-tools";
import { maxPreviewItems, normalizeQuestions } from "../src/domain/questions";
import type { Question } from "../src/domain/types";

const previewItems = [
  { title: " Map the flow ", id: "CB-1", stage: "Done", start: "2026-05-11", due: "2026-05-12" },
  { title: "Test", stage: "To do", due: "2026-02-31x" },
];

function normalizeLayout(question: Partial<Question>) {
  return normalizeQuestions([{ question: "Which layout?", options: ["Board", "Notes"], ...question } as Question])[0]!;
}

test("previews keep the order of the options and share the trimmed sample items", () => {
  const question = normalizeLayout({
    previews: [{ kind: "board" }, { kind: "markdown", content: "# Notes" }],
    previewItems,
  });
  expect(question.previews).toEqual([{ kind: "board" }, { kind: "markdown", content: "# Notes" }]);
  expect(question.previewItems).toEqual([
    { title: "Map the flow", id: "CB-1", stage: "Done", start: "2026-05-11", due: "2026-05-12" },
    { title: "Test", stage: "To do" },
  ]);
});

test("a preview with nothing to show is dropped without shifting the others", () => {
  const question = normalizeLayout({ previews: [{ kind: "board" }, { kind: "html", content: "<p>Notes</p>" }] });
  expect(question.previews).toEqual([undefined, { kind: "html", content: "<p>Notes</p>" }]);
  expect(question).not.toHaveProperty("previewItems");
  expect(normalizeLayout({ previews: [{ kind: "markdown", content: " " }] })).not.toHaveProperty("previews");
  expect(normalizeLayout({ options: undefined, previews: [{ kind: "board" }], previewItems })).not.toHaveProperty("previews");
});

test("discarding blank options keeps descriptions and previews with their original labels", () => {
  const question = normalizeLayout({
    options: ["Board", " ", "Notes"],
    descriptions: ["Board view", "Unused", " Notes view "],
    previews: [{ kind: "board" }, { kind: "list" }, { kind: "markdown", content: "Notes" }],
    previewItems,
    suggestFirstOption: false,
  });
  expect(question.options).toEqual(["Board", "Notes"]);
  expect(question.descriptions).toEqual(["Board view", "Notes view"]);
  expect(question.previews).toEqual([{ kind: "board" }, { kind: "markdown", content: "Notes" }]);
  expect(question.suggestFirstOption).toBe(false);
});

test("timeline samples discard impossible calendar dates without moving them to another month", () => {
  const question = normalizeLayout({
    previews: [{ kind: "timeline" }],
    previewItems: [{ title: "Release", start: "2024-02-29", due: "2026-02-29" }],
  });
  expect(question.previewItems).toEqual([{ title: "Release", start: "2024-02-29" }]);
});

test("the sample is limited to what a preview can show", () => {
  const crowded = Array.from({ length: maxPreviewItems + 5 }, (_, position) => ({ title: `Item ${position}` }));
  expect(normalizeLayout({ previews: [{ kind: "list" }], previewItems: crowded }).previewItems).toHaveLength(maxPreviewItems);
});

test("ask_user asks for the recommendation first and keeps the option labels intact", () => {
  let guidance = "";
  registerConversationTools((name, description) => {
    if (name === "ask_user") guidance = description;
  });
  expect(guidance).toContain("put the option you recommend first");
  expect(normalizeLayout({}).options).toEqual(["Board", "Notes"]);
});

test("ask_user tells the agent when a preview has nothing to show", () => {
  const schemas = new Map<string, z.ZodType>();
  registerConversationTools((name, _description, shape) => {
    schemas.set(name, z.object(shape as z.ZodRawShape));
  });
  const accepts = (question: object) =>
    schemas.get("ask_user")!.safeParse({ questions: [{ question: "Which layout?", options: ["Board"], ...question }] }).success;
  expect(accepts({ previews: [{ kind: "board" }] })).toBe(false);
  expect(accepts({ previews: [{ kind: "html" }] })).toBe(false);
  expect(accepts({ previews: [{ kind: "board" }], previewItems: [{ title: "Test" }] })).toBe(true);
  expect(accepts({ previews: [{ kind: "timeline" }], previewItems: [{ title: "Test", due: "2026-02-31" }] })).toBe(false);
  expect(accepts({ previews: [{ kind: "markdown", content: "Notes" }] })).toBe(true);
  expect(accepts({})).toBe(true);
});
