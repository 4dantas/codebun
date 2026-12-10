import { test, expect } from "bun:test";
import { join } from "node:path";
import { createCoordinator } from "../src/composition/local-coordinator";
import { ControlServer } from "../src/adapters/mcp/control";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import type { Task } from "../src/domain/types";
import { fixture, fakeAdapters } from "./helpers";

test("wait_agent and list_agents leave the prompt out and list_agents shortens results", async () => {
  const sandbox = await fixture();
  const core = createCoordinator(new Store(join(sandbox.directory, "state/db")), await loadWorkspace(sandbox.repo), fakeAdapters());
  const server = new ControlServer(core, { command: process.execPath, args: [] });
  const dispatch = (method: string, params: object) => (server as any).dispatch(core.main.id, method, params);
  try {
    const now = new Date().toISOString();
    const prompt = (index: number) => `PROMPT-${index} ` + "Implement the change in src/adapters/mcp/control.ts and run the tests. ".repeat(48);
    const result = (index: number) => `RESULT-${index} ` + "Changed control.ts; bun test passed with 12 tests and 0 failures. ".repeat(92);
    const tasks: Task[] = [0, 1, 2, 3].map((index) => ({
      id: `size-${index}`, name: ["Ana", "Bento", "Caio", "Duda"][index], conversationId: core.conversation.id,
      parentId: core.main.id, engine: "claude", model: "fixture-model", effort: "medium", task: "implement",
      tier: "balanced", routeReason: "fixture route reason ".repeat(8),
      routeInput: { avoid: ["codex"] }, rootId: core.conversation.workspace.folders[0]!.id,
      prompt: prompt(index), depth: 1, state: index === 0 ? "running" : "completed", editing: false, generation: 1,
      ...(index === 0 ? {} : { result: result(index) }), createdAt: now, updatedAt: now, startedAt: now,
    }));
    for (const task of tasks) core.store.saveTask(task);
    core.tasks = core.store.tasks(core.conversation.id);
    expect(tasks[0]!.prompt.length).toBeGreaterThan(2900);
    expect(tasks[1]!.result!.length).toBeGreaterThan(5900);

    const active = JSON.stringify(await dispatch("wait_agent", { task_id: "size-0", timeout_ms: 0 }));
    const done = JSON.stringify(await dispatch("wait_agent", { task_id: "size-1", timeout_ms: 0 }));
    const listed = await dispatch("list_agents", {});
    const list = JSON.stringify(listed);
    console.log(`MCP response sizes (chars): wait_agent active=${active.length} done=${done.length} list_agents(4)=${list.length}`);

    for (const text of [active, done, list]) {
      expect(text).not.toContain('"prompt":');
      for (const task of tasks) expect(text).not.toContain(task.prompt.slice(170, 600));
    }
    expect(JSON.parse(active)).toMatchObject({ id: "size-0", name: "Ana", engine: "claude", model: "fixture-model", effort: "medium", state: "running" });
    expect(JSON.parse(active).result).toBeUndefined();
    expect(JSON.parse(done).result).toBe(tasks[1]!.result);
    expect(listed.tasks).toHaveLength(4);
    expect(listed.tasks[1].result.length).toBeLessThan(700);
    expect(listed.tasks[1].promptPreview.length).toBeLessThanOrEqual(160);
    expect(list.length).toBeLessThan(5000);
    core.store.saveTask({ ...tasks[0]!, id: "size-wait", state: "waiting", error: "LOGIN_NEEDED" });
    core.tasks = core.store.tasks(core.conversation.id);
    expect(JSON.parse(JSON.stringify(await dispatch("wait_agent", { task_id: "size-wait", timeout_ms: 0 })))).toMatchObject({ state: "waiting", error: "LOGIN_NEEDED" });
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});
