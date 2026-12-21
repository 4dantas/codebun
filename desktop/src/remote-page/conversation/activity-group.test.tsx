import { beforeAll, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { registerDictionary } from "../i18n";
import { pt } from "../i18n/dictionary.pt";
import { ActivityGroup } from "./activity-group";
import type { ActivityStep } from "./activity-steps";

beforeAll(() => registerDictionary("pt", pt));

const steps: ActivityStep[] = [
  { id: 1, label: "Ler · a.ts", state: "done", repeatCount: 2, durationMs: 400 },
  { id: 2, label: "Rodar · bun test", state: "failed", detail: "exit 1: expected 2", repeatCount: 1 },
  { id: 3, label: "Ler · b.ts", state: "running", repeatCount: 1 },
];
const render = (groupSteps = steps) =>
  renderToStaticMarkup(<ActivityGroup steps={groupSteps} />);

test("a running group heads with exact progress and names each step state", () => {
  const markup = render();
  expect(markup).toContain("2 de 4 concluídas");
  expect(markup).toContain("1 com erro");
  expect(markup).toContain('aria-label="Em andamento"');
  expect(markup).toContain('aria-label="Falhou"');
  expect(markup).toContain('aria-label="2 vezes"');
  expect(markup).toContain("400ms");
  expect(markup).toContain('aria-expanded="true"');
});

test("error details stay hidden until requested", () => {
  const markup = render();
  expect(markup).not.toContain("exit 1: expected 2");
  expect(markup).toContain("Ver erro");
});

test("finished activities collapse and keep older steps available on request", () => {
  const finished = steps.map((step) => ({ ...step, state: "done" as const, detail: undefined }));
  expect(render(finished)).toContain('aria-expanded="false"');
  const longGroup = [...finished, { id: 4, label: "Editar · c.ts", state: "done" as const, repeatCount: 1 }];
  const markup = render(longGroup);
  expect(markup).not.toContain("Ler · a.ts");
  expect(markup).toContain("Mostrar todas (4)");
});

test("locations and output are available through the same details control", () => {
  const markup = render([
    { id: 9, label: "Rodar · lint", state: "done", detail: "3 warnings", location: "src/a.ts:4", repeatCount: 1 },
    { id: 10, label: "Editar", state: "done", location: "src/b.ts:7", repeatCount: 1 },
  ]);
  expect(markup.match(/Ver detalhes/g)).toHaveLength(2);
  expect(markup).not.toContain("src/a.ts:4");
  expect(markup).not.toContain("3 warnings");
});

test("a failure remains visible when several later actions succeed", () => {
  const later = Array.from({ length: 5 }, (_, index) => ({
    id: index + 20,
    label: "Read",
    state: "done" as const,
    repeatCount: 1,
  }));
  const markup = render([...steps, ...later]);
  expect(markup).toContain("Ver erro");
  expect(markup).toContain("Mostrar todas");
});

test("running output opens automatically and successful output folds", () => {
  const command = { id: 11, label: "Lint", detail: "Scanning", repeatCount: 1 };
  expect(render([{ ...command, state: "running" }])).toContain("Scanning");
  expect(render([{ ...command, state: "done" }])).not.toContain("Scanning");
});
