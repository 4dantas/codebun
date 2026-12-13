import { expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { createCoordinator } from "../src/composition/local-coordinator";
import { fakeAdapters, fixture, until } from "./helpers";

async function openChat() {
  const sandbox = await fixture();
  const adapters = fakeAdapters();
  adapters.codex.hold = true;
  const store = new Store(join(sandbox.directory, "state/db"));
  const core = createCoordinator(store, await loadWorkspace(sandbox.repo), adapters);
  return { core, adapters, sandbox };
}

test("the final reply of each turn receives its own usage delta even without streaming", async () => {
  const { core, adapters, sandbox } = await openChat();
  try {
    const sending = core.submitMessage("First");
    await until(() => !!adapters.codex.sessions[0]?.wait);
    const native = adapters.codex.sessions[0]!;
    native.sink.emit({ type: "text", text: "Hello" });
    native.sink.emit({ type: "usage", usage: { inputTokens: 120, outputTokens: 20, cumulative: true } });
    await core.submitMessage("Second");
    native.wait!.resolve({ text: "Hello", status: "completed" });
    await until(() => native.prompts.length === 2);
    native.sink.emit({ type: "usage", usage: { inputTokens: 165, outputTokens: 32, cumulative: true } });
    native.wait!.resolve({ text: "Next", status: "completed" });
    await sending;
    const replies = core.messages().filter((row) => row.role === "assistant").map((row) => row.sender?.reply);
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ inputTokens: 120, outputTokens: 20 });
    expect(replies[0]!.firstTextMs).toBeNumber();
    expect(replies[0]!.durationMs).toBeGreaterThanOrEqual(replies[0]!.firstTextMs!);
    expect(replies[1]).toMatchObject({ inputTokens: 45, outputTokens: 12, durationMs: expect.any(Number) });
    expect(replies[1]).not.toHaveProperty("firstTextMs");
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});

test("only an interrupted partial reply is marked and a later empty turn never overwrites it", async () => {
  const { core, adapters, sandbox } = await openChat();
  try {
    const sending = core.submitMessage("Start");
    await until(() => !!adapters.codex.sessions[0]?.wait);
    const native = adapters.codex.sessions[0]!;
    native.sink.emit({ type: "text", text: "Partial" });
    await core.stopMain();
    await sending;
    const partial = core.messages().find((row) => row.text === "Partial");
    expect(partial?.sender?.reply).toMatchObject({ interrupted: true, durationMs: expect.any(Number) });
    const next = core.submitMessage("Try again");
    await until(() => native.prompts.length === 2);
    native.wait!.resolve({ status: "completed", text: "" });
    await next;
    expect(core.messages().find((row) => row.id === partial!.id)).toEqual(partial);
  } finally {
    await core.shutdown();
    await sandbox.cleanup();
  }
});
