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

test("the work list shows the agents still working and no finished delivery", () => {
  const tasks = [
    { id: "edit", state: "completed", name: "Lia", changeSet: { status: "pending", linesAdded: 3, linesRemoved: 1 } },
    { id: "review", createdAt: "2", review: { reviewTarget: "edit", findings: [{ id: "bug", state: "open", title: "Sem validação" }] } },
    { id: "run", name: "Bento", state: "running", changeSet: { status: "pending" } },
  ] as unknown as Task[];
  const work = summarizeWork({ tasks, activity: { run: { title: "Testando", state: "running", at: 0 } }, nativeAgents: [] });
  const markup = renderToStaticMarkup(<WorkDetails {...work} />);
  for (const label of ["Bento", "Testando"]) expect(markup).toContain(label);
  for (const label of ["Lia", "Sem validação", "+3"]) expect(markup).not.toContain(label);
});

test("permission fields only show supplied metadata, escaping command text", () => {
  expect(renderToStaticMarkup(<PermissionDetails />)).toBe("");
  const markup = renderToStaticMarkup(<PermissionDetails operation={{ command: "cat <input>", directory: "/work" }} />);
  expect(markup).toContain("cat &lt;input&gt;");
  expect(markup).toContain("Diretório");
  expect(markup).not.toContain("Escopo");
});
