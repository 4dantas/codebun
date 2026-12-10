import { expect, test } from "bun:test";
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
