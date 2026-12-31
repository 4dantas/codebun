import { afterEach, expect, test } from "bun:test";
import { describeMcpTool, parseMcpToolName } from "../src/domain/mcp-tool-presentation";
import { setCoreLocale } from "../src/i18n/core";
import { stepLabel } from "../src/presentation/activity";
import { describeAcpTool, describeClaudeTool, describeCodexItem } from "../src/adapters/engines/tool-activity";
import type { ToolStep } from "../src/domain/types";
import { proposalSchema } from "../src/application/model-profiles";

afterEach(() => setCoreLocale("pt"));

const stepFrom = (activity: ReturnType<typeof describeClaudeTool>, state: string): ToolStep => ({
  ...activity,
  state,
});

test("every agent's spelling of a tool name reaches the same server and tool", () => {
  const expected = { server: "codebun", tool: "spawn_agent" };
  expect(parseMcpToolName("mcp__codebun__spawn_agent")).toEqual(expected);
  expect(parseMcpToolName("mcp__plugin_x__list")).toEqual({ server: "plugin_x", tool: "list" });
  expect(parseMcpToolName("codebun-spawn_agent")).toEqual(expected);
  expect(parseMcpToolName("mcp_codebun_spawn_agent")).toEqual(expected);
  expect(parseMcpToolName("functions.mcp__codebun__spawn_agent")).toEqual(expected);
  expect(parseMcpToolName("mcp_github_list_prs")).toEqual({ server: "github", tool: "list_prs" });
  expect(parseMcpToolName("mcp_github.list_prs")).toEqual({ server: "github", tool: "list_prs" });
  expect(parseMcpToolName("mcp_plugin_x:list")).toEqual({ server: "plugin_x", tool: "list" });
  expect(parseMcpToolName("mcp_team_repo_list_prs", ["team", "team_repo"])).toEqual({
    server: "team_repo",
    tool: "list_prs",
  });
  expect(parseMcpToolName("codebun.spawn_agent")).toEqual(expected);
  expect(parseMcpToolName("Read")).toBeUndefined();
  expect(parseMcpToolName("github.list_prs")).toBeUndefined();
});

test("codebun tools read their target from the arguments in pt and en, running and done", () => {
  const delegated = describeClaudeTool("mcp__codebun__spawn_agent", { name: "Iris", prompt: "x" });
  expect(stepLabel(stepFrom(delegated, "running"))).toBe("Delegando a Iris");
  expect(stepLabel(stepFrom(delegated, "completed"))).toBe("Delegou a Iris");
  expect(delegated.kind).toBe("delegate");
  const waited = describeCodexItem({ type: "mcpToolCall", server: "codebun", tool: "wait_agent", arguments: { task_id: "Iris" } })!;
  expect(stepLabel(stepFrom(waited, "completed"))).toBe("Aguardou Iris");
  expect(stepLabel(stepFrom(waited, "failed"))).toBe("Falhou · Iris");
  setCoreLocale("en");
  const applied = describeClaudeTool("mcp__codebun__apply_changes", { task_id: "Iris", revision: "r" });
  expect(stepLabel(stepFrom(applied, "running"))).toBe("Applying changes from Iris");
  expect(stepLabel(stepFrom(applied, "done"))).toBe("Applied changes from Iris");
  const listed = describeClaudeTool("mcp__codebun__list_agents", {});
  expect(stepLabel(stepFrom(listed, "done"))).toBe("Listed agents");
});

test("third-party tools keep the server for the icon and a humanized title", () => {
  expect(describeMcpTool({ server: "context7", tool: "resolve-library-id" }, {})).toEqual({
    kind: "other",
    title: "context7 · Resolve library id",
    server: "context7",
  });
  expect(describeAcpTool({ title: "mcp__github__createIssue", toolCallId: "1" })).toMatchObject({
    server: "github",
    title: "github · Create Issue",
  });
});

test("only agent-reference arguments mark the MCP target as an agent", () => {
  const agentId = "delegate-id";
  const targets = [
    ["wait_agent", { task_id: agentId, timeout_ms: 500 }],
    ["interrupt_agent", { task_id: agentId }],
    ["review_changes", { task_id: agentId }],
    ["apply_changes", { task_id: agentId, revision: "revision" }],
    ["send_message", { target: agentId, message: "Please review the diff" }],
  ] as const;
  for (const [tool, args] of targets)
    expect(describeClaudeTool(`mcp__codebun__${tool}`, args)).toMatchObject({
      target: agentId,
      targetIsAgent: true,
    });
  expect(describeClaudeTool("mcp__codebun__search_history", { query: agentId })).toMatchObject({ target: agentId });
  expect(describeClaudeTool("mcp__codebun__search_history", { query: agentId })).not.toHaveProperty("targetIsAgent");
});

test("model profile activity uses the family validated by the bridge schema", () => {
  const args = proposalSchema.parse({
    family: "example-model",
    tier: "balanced",
    goodAt: ["implement"],
    facts: { vision: true },
    sources: [{ title: "Model docs", url: "https://example.test/models", date: "2026-12-01" }],
  });
  const proposal = describeClaudeTool("mcp__codebun__propose_model_profile", args);
  expect(stepLabel(stepFrom(proposal, "completed"))).toBe("Propôs perfil de modelos example-model");
});

test("progressive calls display the inner tool and its arguments on Codex and ACP", () => {
  const args = { name: "show_in_panel", arguments: { path: "src/a.ts", line: 8 } };
  const direct = describeClaudeTool("mcp__codebun__show_in_panel", args.arguments);
  expect(describeCodexItem({ type: "mcpToolCall", server: "codebun", tool: "tool_call", arguments: args })).toEqual(direct);
  expect(describeAcpTool({ title: "functions.mcp__codebun__tool_call", kind: "other", rawInput: args })).toEqual(direct);
  expect(describeMcpTool({ server: "github", tool: "tool_call" }, args)).toMatchObject({
    title: "github · Tool call",
    server: "github",
  });
  expect(describeMcpTool({ server: "codebun", tool: "tool_call" }, { name: "tool_call" })).toMatchObject({
    title: "codebun · Tool call",
  });
});

test("tool discovery displays the query with localized running and completed verbs", () => {
  const update = { title: "mcp_codebun_tool_search", rawInput: { query: "memory" } };
  const searching = describeAcpTool(update);
  expect(stepLabel(stepFrom(searching, "running"))).toBe("Procurando ferramentas memory");
  expect(stepLabel(stepFrom(searching, "completed"))).toBe("Procurou ferramentas memory");
  setCoreLocale("en");
  const english = describeAcpTool(update);
  expect(stepLabel(stepFrom(english, "running"))).toBe("Searching for tools memory");
  expect(stepLabel(stepFrom(english, "completed"))).toBe("Searched for tools memory");
});

test("each Copiloto step says what it did and to what, running and done", () => {
  const label = (args: Record<string, unknown>, state: string) =>
    stepLabel(stepFrom(describeClaudeTool("mcp__codebun__control_computer", args), state));
  const purpose = "Guardar o arquivo";
  expect(label({ type: "click", target: "Salvar", purpose }, "running")).toBe("Clicando em Salvar");
  expect(label({ type: "click", target: "Salvar", purpose }, "completed")).toBe("Clicou em Salvar");
  expect(label({ type: "key", keys: "ctrl+s", purpose }, "completed")).toBe("Pressionou ctrl+s");
  expect(label({ type: "text", text: "segredo", purpose: "Preencher o nome" }, "completed")).toBe("Digitou Preencher o nome");
  expect(label({ type: "screenshot", purpose: "Ver o editor" }, "completed")).toBe("Viu a tela Ver o editor");
  expect(label({ type: "point", target: "Entrar", purpose }, "completed")).toBe("Apontou para Entrar");
  expect(label({ type: "wait", seconds: 2 }, "completed")).toBe("Aguardou");
  expect(label({ type: "release" }, "completed")).toBe("Liberou o computador");
  expect(label({ type: "unknown", purpose }, "completed")).toBe("Usou o computador");
  expect(label({ name: "control_computer", arguments: { type: "drag", target: "Cartão" } }, "completed")).toBe("Usou o computador");
  setCoreLocale("en");
  expect(label({ type: "scroll", target: "Results", purpose }, "running")).toBe("Scrolling Results");
});
