import { beforeAll, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Permission } from "../../contracts/protocol";
import { i18n, registerDictionary } from "../i18n";
import { pt } from "../i18n/dictionary.pt";
import { PendingQuestion } from "./pending-question";
import {
  collectStages,
  describeNotes,
  measureTimeline,
  orderByStart,
  stageTone,
} from "./preview-sample";

beforeAll(() => {
  registerDictionary("pt", pt);
  i18n.setLocale("pt");
});

const previewItems = [
  { title: "Testar", stage: "A fazer", assignee: "Ana", start: "2026-05-14", due: "2026-05-16" },
  { title: "Configurar", stage: "Fazendo", assignee: "Lia", due: "2026-05-12" },
  { title: "Mapear", stage: "Feito", start: "2026-05-11", due: "2026-05-11" },
  { title: "Algum dia" },
];

function renderQuestion(kind: "board" | "timeline" | "html", content?: string) {
  const permission = {
    id: "ask",
    title: "Layout",
    detail: "O quadro **muda** toda semana.",
    questions: [{ question: "Qual layout?", options: ["Primeiro", "Outro"], previews: [{ kind, content }], previewItems }],
  } as unknown as Permission;
  return renderToStaticMarkup(<PendingQuestion permission={permission} disabled={false} />);
}

test("the card shows the context as rich text and the first layout before any choice", () => {
  const markup = renderQuestion("board");
  expect(markup.match(/>Recomendada</g)).toHaveLength(1);
  expect(markup).toContain("<strong>muda</strong>");
  for (const label of ["Prévia: Primeiro", "Sem etapa", "A fazer", "Configurar", "Todos os responsáveis"])
    expect(markup).toContain(label);
  expect(markup).not.toContain("Sugerir um ajuste");
});

test("each choice group suggests one option without selecting it or altering the submitted label", () => {
  const permission: Permission = {
    id: "ask",
    actorId: "main",
    title: "Preferências",
    detail: "",
    questions: [
      { question: "Onde?", options: ["Local", "Nuvem"] },
      { question: "Quais?", options: ["Quadro", "Lista (Recommended)"], multiple: true },
      { question: "Outro detalhe?" },
      { question: "Executar?", options: ["Sim", "Não"], suggestFirstOption: false },
    ],
  };
  const markup = renderToStaticMarkup(<PendingQuestion permission={permission} disabled={false} />);
  expect(markup.match(/>Recomendada</g)).toHaveLength(2);
  expect(markup).toMatch(/>Local<.*?>Recomendada<.*?>Nuvem</s);
  expect(markup).toMatch(/>Quadro<.*?>Lista<.*?>Recomendada</s);
  expect(markup).toContain('value="Lista (Recommended)"');
  expect(markup).not.toContain('checked=""');
});

test("a page preview is sandboxed without scripts and keeps its markup escaped", () => {
  const markup = renderQuestion("html", "<script>steal()</script>");
  expect(markup).toContain('sandbox=""');
  expect(markup).not.toContain("<script>");
});

test("the timeline places dated items on the calendar and leaves undated ones last", () => {
  const rows = previewItems.map((item, position) => ({ item, position }));
  expect(orderByStart(rows).map(({ item }) => item.title)).toEqual(["Mapear", "Configurar", "Testar", "Algum dia"]);
  const timeline = measureTimeline(previewItems)!;
  expect(timeline.place(previewItems[0])).toEqual({ offset: 0.5, length: 0.5 });
  expect(timeline.place(previewItems[3])).toBeUndefined();
  expect(measureTimeline([{ title: "Algum dia" }])).toBeUndefined();
  expect(renderQuestion("timeline")).toContain("Sem data");
});

test("the first stage waits, the last is finished and the others are active", () => {
  const stages = collectStages(previewItems);
  expect([...stages, undefined].map((stage) => stageTone(stages, stage))).toEqual(["neutral", "warning", "success", "neutral"]);
});

test("a note follows its option and names it only when several were chosen", () => {
  const notes = { Quadro: " mais largo ", Lista: "", Outra: "não escolhida" };
  expect(describeNotes(["Quadro"], notes)).toBe("mais largo");
  expect(describeNotes(["Quadro", "Lista"], notes)).toBe("Quadro: mais largo");
  expect(describeNotes(["Lista"], notes)).toBeUndefined();
});

test("labels matching inherited properties only use notes typed by the person", () => {
  expect(describeNotes(["constructor"], {})).toBeUndefined();
  expect(describeNotes(["toString", "__proto__"], { ["__proto__"]: "test" })).toBe("__proto__: test");
});
