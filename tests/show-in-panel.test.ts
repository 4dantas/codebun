import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { runControlOperation } from "../src/adapters/mcp/control-operations";
import type { Coordinator } from "../src/application/coordinator";

test("show_in_panel tells the window of this conversation what to open, and wants exactly one target", async () => {
  const emitted: unknown[][] = [];
  const core = { conversation: { id: "c1" }, emit: (...event: unknown[]) => emitted.push(event) } as unknown as Coordinator;
  expect(await runControlOperation(core, "a", "show_in_panel", { path: "/w/flow.mmd", line: 3 })).toEqual({ shown: true });
  await runControlOperation(core, "a", "show_in_panel", { url: "https://example.com" });
  expect(emitted).toEqual([
    ["panelShow", { conversationId: "c1", path: "/w/flow.mmd", line: 3 }],
    ["panelShow", { conversationId: "c1", url: "https://example.com" }],
  ]);
  await expect(runControlOperation(core, "a", "show_in_panel", {})).rejects.toThrow();
  await expect(runControlOperation(core, "a", "show_in_panel", { url: "https://a.b", path: "/x" })).rejects.toThrow();
  expect(emitted).toHaveLength(2);
});

test("a relative panel output belongs to the presenting agent's working directory", async () => {
  const emitted: unknown[][] = [];
  const workingDirectory = resolve("repo", "docs");
  const core = {
    conversation: { id: "conversation", workspace: { activeRootId: "app", folders: [{ id: "app", path: "/repo/app" }] } },
    actor: () => ({ metrics: { cwd: workingDirectory } }),
    emit: (...event: unknown[]) => emitted.push(event),
  } as unknown as Coordinator;
  await runControlOperation(core, "delegate", "show_in_panel", { path: "report.html" });
  expect(emitted).toEqual([["panelShow", { conversationId: "conversation", path: resolve(workingDirectory, "report.html"), line: undefined }]]);
});

test("draw_on_whiteboard hands the request to the board of this conversation", async () => {
  const emitted: unknown[][] = [];
  const core = { conversation: { id: "c1" }, emit: (...event: unknown[]) => emitted.push(event) } as unknown as Coordinator;
  expect(await runControlOperation(core, "a", "draw_on_whiteboard", { request: "o fluxo de login" })).toEqual({ requested: true });
  expect(emitted).toEqual([["whiteboardRequest", { conversationId: "c1", request: "o fluxo de login" }]]);
});

test("draw_on_whiteboard says so instead of pretending when the board cannot draw", async () => {
  const emitted: unknown[][] = [];
  const core = {
    conversation: { id: "c1" },
    editor: { canDrawOnWhiteboard: () => false },
    emit: (...event: unknown[]) => emitted.push(event),
  } as unknown as Coordinator;
  const answer: any = await runControlOperation(core, "a", "draw_on_whiteboard", { request: "o fluxo" });
  expect(answer.requested).toBe(false);
  expect(answer.reason).toBeTruthy();
  expect(emitted).toEqual([]);
});

test("get_diagnostics resolves paths from the agent's working directory and get_editor_state reads the editor", async () => {
  const asked: unknown[] = [];
  const workingDirectory = resolve("repo", "app");
  const snapshot = { path: "/repo/app/a.ts", line: 3, column: 1, openPaths: ["/repo/app/a.ts"], unsavedPaths: [] };
  const core = {
    conversation: { id: "c1", workspace: { activeRootId: "app", folders: [] } },
    actor: () => ({ metrics: { cwd: workingDirectory } }),
    editor: {
      diagnostics: async (paths: string[] | undefined) => (asked.push(paths), { diagnostics: [], checkedPaths: paths ?? [], unsupportedPaths: [], truncated: false }),
      snapshot: () => snapshot,
      canDrawOnWhiteboard: () => true,
    },
  } as unknown as Coordinator;
  await runControlOperation(core, "a", "get_diagnostics", { paths: ["src/a.ts", "/abs/b.ts"] });
  await runControlOperation(core, "a", "get_diagnostics", {});
  expect(asked).toEqual([[resolve(workingDirectory, "src/a.ts"), "/abs/b.ts"], undefined]);
  expect(await runControlOperation(core, "a", "get_editor_state", {})).toEqual(snapshot);
});

test("editor tools fail clearly outside the CodeBun window", async () => {
  const core = { conversation: { id: "c1" } } as unknown as Coordinator;
  await expect(runControlOperation(core, "a", "get_editor_state", {})).rejects.toThrow();
  await expect(runControlOperation(core, "a", "get_diagnostics", {})).rejects.toThrow();
});
