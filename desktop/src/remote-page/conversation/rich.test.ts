import { expect, test } from "bun:test";
import { splitReplySegments } from "./rich";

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
