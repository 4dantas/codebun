import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Conversation } from "../../src/domain/types";
import { Store } from "../../src/adapters/storage/store";
import { analyze, read, savedInsights } from "../src/host/services/insights";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "insights-"));
  directories.push(directory);
  const store = new Store(join(directory, "db"));
  const conversation = { id: "c1", title: "Totals", engine: "claude", workspace: { id: "w", name: "w", folders: [], activeRootId: "r" }, generation: 1, createdAt: "", mode: "auto" } as unknown as Conversation;
  store.saveConversation(conversation);
  store.addMessage("c1", "principal:r", { role: "user", content: "Fix totals" });
  store.addMessage("c1", "principal:r", {
    role: "activity",
    content: JSON.stringify({ title: "Bash", kind: "run", target: "bun test", state: "failed" }),
  });
  store.addMessage("c1", "principal:r", {
    role: "activity",
    content: JSON.stringify({ title: "Bash", kind: "run", target: "bun test", state: "completed" }),
  });
  store.addMessage("c1", "call:x", { role: "user", content: "said on a call" });
  return store;
}

test("analyze reads the stored rows, keeps the report with the session and refuses an unknown one", () => {
  const store = fixture();
  expect(savedInsights(store, "c1")).toBeUndefined();
  const saved = analyze(store, "c1");
  expect(saved.report.numbers.turns).toBe(1);
  expect(saved.report.problems.map((problem) => problem.kind)).toEqual(["test-recovered"]);
  expect(savedInsights(store, "c1")?.generatedAt).toBe(saved.generatedAt);
  expect(() => analyze(store, "nope")).toThrow();
  store.close();
});

test("read keeps a valid reading, discards an invalid one, and analyze drops the old reading", async () => {
  const store = fixture();
  const prompts: string[] = [];
  const answer = (text: string) => ({ store, readOnlyTurn: async (prompt: string) => (prompts.push(prompt), text) });
  await expect(read(answer("not json"), "c1", "en")).rejects.toThrow();
  expect(savedInsights(store, "c1")?.reading).toBeUndefined();
  const good = JSON.stringify({ kind: "Bug fix", size: "S", impacts: [{ problem: "p1", impact: "Slow." }], rewrite: "Fix totals." });
  const saved = await read(answer(good), "c1", "en");
  expect(saved.reading).toMatchObject({ kind: "Bug fix", size: "S" });
  expect(prompts[0]).toContain("Fix totals");
  expect(savedInsights(store, "c1")?.reading?.size).toBe("S");
  expect(analyze(store, "c1").reading).toBeUndefined();
  store.close();
});
