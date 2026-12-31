import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { btwTools } from "../src/application/btw";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { ControlServer } from "../src/adapters/mcp/control";
import { fixture, fakeAdapters, until } from "./helpers";
import { commandSuggestions } from "../src/presentation/commands/slash-commands";

test("/btw is suggested in the desktop composer only", () => {
  expect(
    commandSuggestions("/btw", true).map((command) => command.name),
  ).toEqual(["/btw"]);
  expect(commandSuggestions("/btw")).toEqual([]);
});

async function setup() {
  const f = await fixture();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    new Store(join(f.directory, "state/db")),
    await loadWorkspace(f.repo),
    adapters,
  );
  await core.switch("claude");
  return {
    ...f,
    core,
    adapters,
    done: async () => {
      await core.shutdown();
      await f.cleanup();
    },
  };
}

test("side questions reuse the attendant, enforce read-only and leave a busy principal and queue alone", async () => {
  const f = await setup();
  try {
    f.adapters.claude.hold = true;
    const principalTurn = f.core.submitMessage("MAIN_TASK");
    await until(() => !!f.adapters.claude.sessions.at(-1)?.wait);
    const principal = f.adapters.claude.sessions.at(-1)!;
    const actor = await f.core.openCall(
      { engine: "claude", model: "fixture" },
      true,
    );
    const side = f.adapters.claude.sessions.at(-1)!;
    expect(side.options).toMatchObject({
      mode: "plan",
      readOnly: true,
      model: "fixture",
      mcp: {},
    });
    expect(side.options.instructions).toContain("MAIN_TASK");
    expect(side.options.instructions).not.toContain(
      "attendant of a phone call",
    );
    const answer = f.core.callTurn("SIDE_QUESTION");
    await until(() => !!side.wait);
    side.sink.emit({ type: "text", text: "Streaming side answer" });
    await until(
      () =>
        f.core.store
          .messages(f.core.conversation.id, 20, { actorId: actor.id })
          .at(-1)?.text === "Streaming side answer",
    );
    expect(
      f.core.store
        .messages(f.core.conversation.id, 20, { actorId: actor.id })
        .at(-1)?.text,
    ).toBe("Streaming side answer");
    expect(f.core.main.session).toBe(principal.session);
    expect(f.core.main.state).toBe("running");
    expect(principal.wait).toBeDefined();
    expect(principal.prompts).toHaveLength(1);
    expect(principal.prompts.join("\n")).not.toContain("SIDE_QUESTION");
    expect(f.core.queuedMessages).toEqual([]);
    expect(f.core.main.inbox).toEqual([]);
    expect(f.core.messages().some((row) => row.actorId === actor.id)).toBe(
      false,
    );
    expect(f.core.context(f.core.main)).not.toContain("SIDE_QUESTION");
    expect(f.core.store.userMessages()).toEqual(["MAIN_TASK"]);
    side.wait!.resolve({ text: "Streaming side answer", status: "completed" });
    expect(await answer).toEqual({ answer: "Streaming side answer", shouldEndCall: false });
    f.core.store.addMessage(
      f.core.conversation.id,
      f.core.main.id,
      { role: "assistant", content: "NEW_MAIN_CONTEXT" },
    );
    const followup = f.core.callTurn("FOLLOWUP");
    await until(() => !!side.wait);
    expect(side.prompts.at(-1)).toContain("NEW_MAIN_CONTEXT");
    expect(side.prompts.at(-1)).toEndWith("FOLLOWUP");
    await expect(
      f.core.spawn(actor.id, { prompt: "Delegate", editing: false }),
    ).rejects.toThrow();
    expect(() => f.core.requestCallEnd(actor.id)).toThrow();
    expect(() => f.core.askPrincipal(actor.id, "Change files")).toThrow();
    expect(() => f.core.message(actor.id, "principal", "Send this")).toThrow();
    expect(
      await side.sink.ask({ id: "edit", title: "Edit file", detail: "" }),
    ).toEqual({ allow: false });
    expect(f.core.permissions).toEqual([]);
    await f.core.closeCall();
    await followup;
    expect(f.core.attendant).toBeUndefined();
    expect(principal.wait).toBeDefined();
    await f.core.stopMain();
    await principalTurn;
  } finally {
    await f.done();
  }
});

test("voice and text attendants cannot occupy the shared session at once", async () => {
  const f = await setup();
  try {
    await f.core.openCall({ engine: "claude" });
    await expect(f.core.openCall({ engine: "claude" }, true)).rejects.toThrow();
    await f.core.closeCall();
    await f.core.openCall({ engine: "claude" }, true);
    await expect(f.core.openCall({ engine: "claude" })).rejects.toThrow();
  } finally {
    await f.done();
  }
});

test("the bridge advertises only consultative tools and the control server rejects every mutation", async () => {
  const f = await setup();
  const server = new ControlServer(f.core, {
    command: process.execPath,
    args: [resolve("src/cli.ts")],
  });
  let client: Client | undefined;
  try {
    await server.start();
    const actor = await f.core.openCall({ engine: "claude" }, true);
    const bridge = f.adapters.claude.sessions.at(-1)!.options.bridge!;
    expect(bridge.env.CODEBUN_CONTROL_ROLE).toBe("btw");
    client = new Client({ name: "btw-test", version: "1" });
    await client.connect(
      new StdioClientTransport({ ...bridge, stderr: "pipe" }),
    );
    expect(
      (await client.listTools()).tools.map((tool) => tool.name).sort(),
    ).toEqual([...btwTools].sort());
    const context: any = await client.callTool({
      name: "get_context",
      arguments: {},
    });
    expect(context.isError).not.toBe(true);
    for (const method of [
      "spawn_agent",
      "ask_principal",
      "send_message",
      "interrupt_agent",
      "update_goal",
      "apply_changes",
      "review_changes",
    ])
      await expect(
        (server as any).dispatch(actor.id, method, {}),
      ).rejects.toThrow();
    expect(f.core.tasks).toEqual([]);
    expect(f.core.queuedMessages).toEqual([]);
  } finally {
    await client?.close();
    await server.close();
    await f.done();
  }
}, 15000);
