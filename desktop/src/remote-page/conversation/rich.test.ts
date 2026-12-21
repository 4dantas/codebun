import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { i18n, loadLocale } from "../i18n";
import { Rich } from "./rich";
import { parseTextBlocks, type CodeBlock, type TextBlock } from "./text-blocks";

function renderReply(
  text: string,
  { className, locale = "pt" }: { className?: string; locale?: typeof i18n.locale } = {},
) {
  const previous = i18n.locale;
  i18n.setLocale(locale);
  try {
    return renderToStaticMarkup(createElement(Rich, { text, className }));
  } finally {
    i18n.setLocale(previous);
  }
}

const paragraph = (text: string): TextBlock => ({ kind: "paragraph", text });
const listItem = (text: string) => ({ blocks: [paragraph(text)] });
const code = (code: string, language = "", closed = true): CodeBlock => ({
  kind: "code",
  code,
  language,
  closed,
});

test("a reply splits into paragraphs and fenced code", () => {
  expect(
    parseTextBlocks("Veja:\n```ts\nconst name = 1;\n\ncall();\n```\nFim `x`."),
  ).toEqual([
    paragraph("Veja:"),
    code("const name = 1;\n\ncall();", "ts"),
    paragraph("Fim `x`."),
  ]);
});

test("a fence still streaming is code to the end, and blank text is dropped", () => {
  expect(parseTextBlocks("\n\n```\nls -la")).toEqual([
    code("ls -la", "", false),
  ]);
  expect(parseTextBlocks("só texto")).toEqual([paragraph("só texto")]);
  expect(parseTextBlocks("")).toEqual([]);
  expect(parseTextBlocks("```npm i``` instala\r\n```sh\r\nls\r\n```")).toEqual([
    paragraph("```npm i``` instala"),
    code("ls", "sh"),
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
    {
      kind: "list",
      ordered: false,
      start: 1,
      items: [listItem("um"), listItem("dois **forte**")],
    },
    {
      kind: "list",
      ordered: true,
      start: 1,
      items: [listItem("primeiro"), listItem("segundo")],
    },
    { kind: "quote", blocks: [paragraph("citação\nem duas")] },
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
    { kind: "list", ordered: false, start: 1, items: [listItem("item")] },
    { kind: "heading", level: 1, text: "fim" },
  ]);
});

test("consecutive prose, code and nested lists each render in order", () => {
  const html = renderReply(
    "antes\n\n- lista\n```\ncódigo\n```\ndepois\n\n- fim",
  );
  expect(html).toMatch(
    /<p>antes<\/p>.*<li>lista<\/li>.*<pre[^>]*><code>código<\/code><\/pre>.*<p>depois<\/p>.*<li>fim<\/li>/,
  );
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
    { kind: "list", ordered: false, start: 1, items: [listItem("l | m")] },
    { kind: "quote", blocks: [paragraph("q | r")] },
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
    {
      kind: "list",
      ordered: false,
      start: 1,
      items: [listItem("a"), listItem("b")],
    },
    {
      kind: "list",
      ordered: true,
      start: 1,
      items: [listItem("c"), listItem("d")],
    },
    { kind: "list", ordered: false, start: 1, items: [listItem("e")] },
  ]);
});

test("an ordered list keeps its first number and renders it as start", () => {
  expect(parseTextBlocks("3. c\n4. d")).toEqual([
    {
      kind: "list",
      ordered: true,
      start: 3,
      items: [listItem("c"), listItem("d")],
    },
  ]);
  expect(renderReply("5. e\n6. f")).toContain('<ol start="5"');
});

test("only lines with enough indentation continue a list item", () => {
  expect(parseTextBlocks("- a\n  mais a\n- b\n\n solto")).toEqual([
    {
      kind: "list",
      ordered: false,
      start: 1,
      items: [listItem("a\nmais a"), listItem("b")],
    },
    { kind: "paragraph", text: " solto" },
  ]);
});

test("an indented heading after a list item starts its own block", () => {
  expect(parseTextBlocks("- item\n # Title")).toEqual([
    { kind: "list", ordered: false, start: 1, items: [listItem("item")] },
    { kind: "heading", level: 1, text: "Title" },
  ]);
});

test("a line whose only pipe is escaped is not a table row", () => {
  expect(parseTextBlocks("a \\| b\n---")).toEqual([{ kind: "paragraph", text: "a \\| b\n---" }]);
});

test("only a matching fence of sufficient length closes code", () => {
  const nested = "```ts\nline\n```\n~~~\n~~~~ not a closer";
  const open = `~~~~markdown\n${nested}`;
  expect(parseTextBlocks(open)).toEqual([code(nested, "markdown", false)]);
  expect(parseTextBlocks(`${open}\n~~~~~ \nnext`)).toEqual([
    code(nested, "markdown"),
    paragraph("next"),
  ]);
  expect(parseTextBlocks("~~~json\n{}\n~~")).toEqual([
    code("{}\n~~", "json", false),
  ]);
});

test("quoted fences and fences inside nested tasks stay inside their containers", () => {
  const streaming =
    "> - [x] Planejar\n>   - [ ] Revisar\n>     ~~~sh\n>     ls\n>     ";
  const quote = (closed: boolean): TextBlock[] => [
    {
      kind: "quote",
      blocks: [
        {
          kind: "list",
          ordered: false,
          start: 1,
          items: [
            {
              checked: true,
              blocks: [
                paragraph("Planejar"),
                {
                  kind: "list",
                  ordered: false,
                  start: 1,
                  items: [
                    {
                      checked: false,
                      blocks: [
                        paragraph("Revisar"),
                        code(closed ? "ls" : "ls\n", "sh", closed),
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ];
  expect(parseTextBlocks(streaming)).toEqual(quote(false));
  expect(parseTextBlocks(`${streaming}~~~\nfim`)).toEqual([
    ...quote(true),
    paragraph("fim"),
  ]);
});

test("only explicit HTTP and HTTPS destinations become isolated links", () => {
  const html = renderReply(
    [
      "[Docs](https://example.com/wiki/Page_(one))",
      "<http://example.org>",
      "Visite https://example.net.",
    "IPv6 (http://[::1]).",
      "[javascript](javascript:alert(1))",
      "[data](data:text/html,hello)",
      "[protocol-relative](//example.com)",
      "[relative](/api)",
      "[credentials](https://user:pass@example.com)",
      "[backslash](https://example.com\\bad)",
      "[control](https://example.com\u0000bad)",
      "![image](https://example.com/track)",
      "`https://example.com/code`",
      '<img src="https://example.com/track" onerror="alert(1)">',
    ].join("\n"),
  );
  expect(html.match(/<a /g)).toHaveLength(4);
  expect(html).toContain(
    'href="https://example.com/wiki/Page_(one)" target="_blank" rel="noopener noreferrer"',
  );
  expect(html).toContain('href="http://example.org/"');
  expect(html).toContain('href="https://example.net/"');
  expect(html).toContain('href="http://[::1]/"');
  expect(html).toContain("[javascript](javascript:alert(1))");
  expect(html).toContain("&lt;img src=");
  expect(html).not.toContain("<img");
});

test("tasks expose read-only checkbox states and keep ordered starts", () => {
  const html = renderReply(
    "3. [X] **Feito**\n4. [ ] Pendente\n5. Linha comum\n6. [ ]sem espaço",
  );
  expect(html).toContain('<ol start="3"');
  expect(html).toMatch(
    /type="checkbox" disabled="" aria-label="Feito" checked=""/,
  );
  expect(html).toMatch(/type="checkbox" disabled="" aria-label="Pendente"\/>/);
  expect(html.match(/type="checkbox"/g)).toHaveLength(2);
  expect(html).toContain("[ ]sem espaço");
});

test("JSON exploration starts closed and appears only for a complete valid JSON fence", () => {
  const source = '~~~JSON\n{"nested":{"name":"<script>"}}';
  const complete = renderReply(`${source}\n~~~`);
  expect(complete).toContain("Explorar JSON");
  expect(complete).toContain("Copiar código");
  expect(complete).toContain("1 item</span>");
  expect(complete).toContain("&lt;script&gt;");
  expect(complete).not.toContain("<script>");
  expect(complete).not.toContain("<details open");
  expect(renderReply(source)).not.toContain("Explorar JSON");
  expect(renderReply("~~~json\n{ WIP }\n~~~")).not.toContain("Explorar JSON");
  expect(renderReply("~~~json\nnull\n~~~")).toContain("Explorar JSON");
});

test("table controls, numeric chart and copy actions are translated in English", () => {
  const html = renderReply(
    "| Name | Score |\n|---|---|\n| First | 10 |\n| Second | 2 |\n~~~\ncode\n~~~",
    { locale: "en" },
  );
  expect(html).toContain('aria-label="Filter table"');
  expect(html).toContain('aria-label="Sort by Score"');
  expect(html).toContain("<table>");
  expect(html).toContain("2 of 2 rows");
  expect(html).toContain("View bar chart");
  expect(html).toContain("Copy code");
});

test("a collapsed preview leaves interactive elements out of the tab order", () => {
  const html = renderReply(
    "https://example.com\n| Name |\n|---|\n| First |\n~~~json\n{}\n~~~",
    { className: "remote-clamp" },
  );
  expect(html).not.toMatch(/<a |<button|<input|<details|tabindex=/i);
  expect(html).toContain("https://example.com");
  expect(html).toContain("<table>");
  expect(html).toContain("<code>{}</code>");
});

test("rows with additional cells retain their data and get sortable columns", () => {
  const html = renderReply("| Nome |\n|---|\n| item | extra |");
  expect(html).toContain('aria-label="Ordenar por Coluna 2"');
  expect(html).toContain("<td>extra</td>");
  expect(html).toContain("1 de 1 linha</span>");
});

test("bold links, tab-indented lists and indented fences remain interactive", () => {
  expect(renderReply("**[PR 8](https://example.com/pr/8)**")).toContain('<strong><a');
  expect(renderReply("- a\n\t- b\n\t- c")).toContain("<ul><li>b</li><li>c</li></ul>");
  expect(renderReply("Rode:\n\n    ~~~sh\n    ls\n    ~~~")).toContain("<code>ls</code>");
});

test("a Portuguese numeric table offers a chart and ordinary currency stays readable", () => {
  expect(renderReply("| X | Y |\n|---|---|\n| A | 1.234,5 |\n| B | 7,2 |")).toContain("Ver gráfico de barras");
  expect(renderReply("R$ 5,00 a R$ 8,00")).toContain("R$ 5,00 a R$ 8,00");
});

test("German numeric tables chart periods as grouping and commas as decimals", async () => {
  await loadLocale("de");
  const markup = renderReply(
    "| Name | Wert |\n|---|---|\n| A | 1.234,5 |\n| B | 617,25 |",
    { locale: "de" },
  );
  expect(markup).toContain('aria-label="Tabelle filtern"');
  expect(markup).toContain("Balkendiagramm anzeigen");
  expect(markup).toContain('style="width:50%"');
});
