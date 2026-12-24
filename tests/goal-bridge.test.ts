import { expect, test } from "bun:test";
import { isClaudeGoalBridgeReady } from "../src/adapters/engines/claude-bridge";
import { isCodexGoalBridgeReady } from "../src/adapters/engines/codex-inspect";
import { NativeRpcError } from "../src/adapters/engines/rpc";

const tools = { get_goal: {}, update_goal: {}, update_goal_steps: {} };

test("Claude waits for connection and only probes through a permission-aware client", async () => {
  let status: "pending" | "connected" = "pending";
  let requests = 0;
  const stream = {
    async mcpServerStatus() { return [{ name: "codebun", status }]; },
    async request() { requests++; },
  };
  const capabilities = ["mcp_call_result_not_for_model_v1", "mcp_call_check_permissions_v1"];
  expect(await isClaudeGoalBridgeReady(stream, { capabilities })).toBeFalse();
  status = "connected";
  expect(await isClaudeGoalBridgeReady(stream, {})).toBeTrue();
  expect(await isClaudeGoalBridgeReady(stream, { capabilities: [capabilities[0]] })).toBeTrue();
  expect(requests).toBe(0);
});

function bridgeClient(probe: () => { content: unknown[]; isError?: boolean }, listed = {}) {
  const calls: unknown[] = [];
  return {
    calls,
    async request(method: string, parameters: unknown) {
      calls.push([method, parameters]);
      if (method === "mcpServerStatus/list") return { data: [{ name: "codebun", tools: listed }] };
      return probe();
    },
  };
}

test("Codex verifies the active Goal session with a read even if all MCP tools are advertised", async () => {
  const unavailable = bridgeClient(() => ({ content: [], isError: true }), tools);
  expect(await isCodexGoalBridgeReady(unavailable, "thread")).toBeFalse();
  expect(unavailable.calls.slice(1)).toEqual([["mcpServer/tool/call", {
    threadId: "thread", server: "codebun", tool: "get_goal", arguments: {},
  }]]);
  const ready = bridgeClient(() => ({ content: [{ type: "text", text: "null" }] }), tools);
  expect(await isCodexGoalBridgeReady(ready, "thread")).toBeTrue();
  const missing = bridgeClient(() => ({ content: [] }), { get_goal: {} });
  expect(await isCodexGoalBridgeReady(missing, "thread")).toBeFalse();
  expect(missing.calls).toHaveLength(1);
});

test("Codex falls back to the tool inventory only for servers without direct MCP calls", async () => {
  const legacy = bridgeClient(() => { throw new NativeRpcError("method not found", -32601); }, tools);
  const broken = bridgeClient(() => { throw new Error("disconnected"); }, tools);
  expect(await isCodexGoalBridgeReady(legacy, "thread")).toBeTrue();
  expect(await isCodexGoalBridgeReady(broken, "thread")).toBeFalse();
});
