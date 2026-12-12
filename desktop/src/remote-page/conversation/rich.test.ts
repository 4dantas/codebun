import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { Rich, splitReplySegments } from "./rich";
import { parseTextBlocks } from "./text-blocks";

test("a reply splits into paragraphs and fenced code", () => {
  expect(splitReplySegments("Veja:\n```ts\nconst a = 1;\n\nb();\n```\nFim `x`.")).toEqual([
    { text: "Veja:" },
    { code: "const a = 1;\n\nb();", language: "ts" },
    { text: "Fim `x`." },
  ]);
});

test("a fence still streaming is code to the end, and blank text is dropped", () => {
  expect(splitReplySegments("\n\n```\nls -la")).toEqual([{ code: "ls -la", language: "" }]);
  expect(splitReplySegments("só texto")).toEqual([{ text: "só texto" }]);
  expect(splitReplySegments("")).toEqual([]);
  expect(splitReplySegments("```npm i``` instala\r\n```sh\r\nls\r\n```")).toEqual([
    { text: "```npm i``` instala" },
    { code: "ls", language: "sh" },
  ]);
});

test("headings, lists, quotes and tables become blocks, and plain lines stay a paragraph", () => {
  const source = [
    "## Título",
    "texto solto",
    "continua",
    "",
    "- um",
    "* dois **forte**",
    "",
    "1. primeiro",
    "2) segundo",
    "",
    "> citação",
    "> em duas",
    "",
    "| Nome | Valor |",
    "| --- | :-: |",
    "| a | 1 |",
    "| b | 2 |",
    "depois da tabela",
  ].join("\n");
  expect(parseTextBlocks(source)).toEqual([
    { kind: "heading", level: 2, text: "Título" },
    { kind: "paragraph", text: "texto solto\ncontinua" },
    { kind: "list", ordered: false, start: 1, items: ["um", "dois **forte**"] },
    { kind: "list", ordered: true, start: 1, items: ["primeiro", "segundo"] },
    { kind: "quote", text: "citação\nem duas" },
    { kind: "table", header: ["Nome", "Valor"], rows: [["a", "1"], ["b", "2"]] },
    { kind: "paragraph", text: "depois da tabela" },
  ]);
});

test("things that only look like markup stay text", () => {
  expect(parseTextBlocks("#sem espaço\n-sem espaço\na | b\n---")).toEqual([
    { kind: "paragraph", text: "#sem espaço\n-sem espaço\na | b\n---" },
  ]);
  expect(parseTextBlocks("")).toEqual([]);
});

test("a table interrupts a paragraph and a list ends at the next heading", () => {
  expect(parseTextBlocks("antes\n| x |\n|---|\n| 1 |\n- item\n# fim")).toEqual([
    { kind: "paragraph", text: "antes" },
    { kind: "table", header: ["x"], rows: [["1"]] },
    { kind: "list", ordered: false, start: 1, items: ["item"] },
    { kind: "heading", level: 1, text: "fim" },
  ]);
});

const renderedChildren = (text: string) =>
  (Rich({ text }) as ReactElement<{ children: ReactElement[] }>).props.children;

test("keys never collide between code segments and text blocks", () => {
  const keys = renderedChildren("a\n\n- b\n```\nc\n```\nd\n\n- e").map((child) => child.key);
  expect(keys).toEqual(["text-0-0", "text-0-1", "code-1", "text-2-0", "text-2-1"]);
  expect(new Set(keys).size).toBe(keys.length);
});

test("a closing hash needs a space before it", () => {
  expect(parseTextBlocks("# C#\n## Título ##\n### F# ###")).toEqual([
    { kind: "heading", level: 1, text: "C#" },
    { kind: "heading", level: 2, text: "Título" },
    { kind: "heading", level: 3, text: "F#" },
  ]);
});

test("an escaped pipe stays inside its cell", () => {
  expect(parseTextBlocks("| a | b |\n|---|---|\n| x \\| y | z |")).toEqual([
    { kind: "table", header: ["a", "b"], rows: [["x | y", "z"]] },
  ]);
});

test("table rows stop at a new block marker even when the line has a pipe", () => {
  expect(
    parseTextBlocks("| a |\n|---|\n| 1 |\n# t | u\n- l | m\n> q | r\n| 2 |"),
  ).toEqual([
    { kind: "table", header: ["a"], rows: [["1"]] },
    { kind: "heading", level: 1, text: "t | u" },
    { kind: "list", ordered: false, start: 1, items: ["l | m"] },
    { kind: "quote", text: "q | r" },
    { kind: "paragraph", text: "| 2 |" },
  ]);
});

test("a separator with another cell count than the header is not a table", () => {
  expect(parseTextBlocks("| a | b |\n|---|\n| 1 | 2 |")).toEqual([
    { kind: "paragraph", text: "| a | b |\n|---|\n| 1 | 2 |" },
  ]);
});

test("a list ends when the marker switches between ordered and unordered", () => {
  expect(parseTextBlocks("- a\n- b\n1. c\n2. d\n- e")).toEqual([
    { kind: "list", ordered: false, start: 1, items: ["a", "b"] },
    { kind: "list", ordered: true, start: 1, items: ["c", "d"] },
    { kind: "list", ordered: false, start: 1, items: ["e"] },
  ]);
});

test("an ordered list keeps its first number and renders it as start", () => {
  expect(parseTextBlocks("3. c\n4. d")).toEqual([
    { kind: "list", ordered: true, start: 3, items: ["c", "d"] },
  ]);
  const list = renderedChildren("5. e\n6. f")[0]!;
  expect(list.type).toBe("ol");
  expect((list.props as { start: number }).start).toBe(5);
});

test("indented lines right after an item continue that item", () => {
  expect(parseTextBlocks("- a\n  mais a\n- b\n\n  solto")).toEqual([
    { kind: "list", ordered: false, start: 1, items: ["a\nmais a", "b"] },
    { kind: "paragraph", text: "  solto" },
  ]);
});

test("an indented heading after a list item starts its own block", () => {
  expect(parseTextBlocks("- item\n # Title")).toEqual([
    { kind: "list", ordered: false, start: 1, items: ["item"] },
    { kind: "heading", level: 1, text: "Title" },
  ]);
});

test("a line whose only pipe is escaped is not a table row", () => {
  expect(parseTextBlocks("a \\| b\n---")).toEqual([{ kind: "paragraph", text: "a \\| b\n---" }]);
});
