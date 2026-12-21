import { beforeAll, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { GoalStep, Task } from "../../contracts/protocol";
import { i18n, registerDictionary } from "../i18n";
import { pt } from "../i18n/dictionary.pt";
import { WorkDetails, summarizeWork } from "./live-status";
import { GoalProgress } from "./goal";
import { PermissionDetails } from "./pending-question";

beforeAll(() => {
  registerDictionary("pt", pt);
  i18n.setLocale("pt");
});

const steps: GoalStep[] = [
  { id: "1", title: "Ler arquivos", status: "done" },
  { id: "2", title: "Testar", status: "in_progress" },
  { id: "3", title: "Publicar", status: "blocked" },
];

test("the compact goal identifies the active or blocked step and drops stale progress", () => {
  const render = (status: string) => renderToStaticMarkup(<GoalProgress steps={steps} status={status} />);
  expect(render("active")).toContain("Testar");
  expect(render("active")).not.toContain("Publicar");
  expect(render("blocked")).toContain("Publicar");
  expect(render("complete")).not.toContain("Testar");
  expect(render("paused")).not.toContain("Testar");
});

test("the work list keeps outstanding deliveries and only the newest unresolved findings", () => {
  const tasks = [
    { id: "edit", state: "completed", name: "Lia", changeSet: { status: "pending", linesAdded: 3, linesRemoved: 1 } },
    { id: "old", createdAt: "1", review: { reviewTarget: "edit", findings: [] } },
    { id: "new", createdAt: "2", review: { reviewTarget: "edit", findings: [
      { id: "bug", state: "open", title: "Sem validação", file: "cart.ts", line: 7 },
      { id: "fixed", state: "fixed", title: "Corrigido" },
    ] } },
    { id: "done", state: "completed", changeSet: { status: "applied" } },
    { id: "none", state: "completed", changeSet: { status: "pending", filesChanged: 0 } },
    { id: "run", name: "Bento", state: "running", changeSet: { status: "pending" } },
  ] as unknown as Task[];
  const work = summarizeWork({ tasks, activity: { run: { title: "Testando", state: "running", at: 0 } }, nativeAgents: [] });
  expect(work.deliveries.map(({ task }) => task.id)).toEqual(["edit"]);
  const markup = renderToStaticMarkup(<WorkDetails {...work} />);
  for (const label of ["Lia", "Bento", "Testando", "Sem validação", "cart.ts:7", "+3", "−1"])
    expect(markup).toContain(label);
  expect(markup).not.toContain("Corrigido");
});

test("permission fields only show supplied metadata, escaping command text", () => {
  expect(renderToStaticMarkup(<PermissionDetails />)).toBe("");
  const markup = renderToStaticMarkup(<PermissionDetails operation={{ command: "cat <input>", directory: "/work" }} />);
  expect(markup).toContain("cat &lt;input&gt;");
  expect(markup).toContain("Diretório");
  expect(markup).not.toContain("Escopo");
});
