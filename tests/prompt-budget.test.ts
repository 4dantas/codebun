import { expect, test } from "bun:test";
import { join } from "node:path";
import { conversationContext, type SessionOpeningContext } from "../src/application/session-opening";
import type { Actor } from "../src/application/actor";
import { createCoordinator } from "../src/composition/local-coordinator";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import type { FakeAdapter } from "./helpers";
import { fakeAdapters, fixture, until } from "./helpers";

const blocks = {
  handoff: /CODEBUN HANDOFF[\s\S]*?END HANDOFF/g,
  goal: /CODEBUN GOAL\n[\s\S]*?END CODEBUN GOAL/g,
  orchestration: /CODEBUN ORCHESTRATION[\s\S]*?END CODEBUN ORCHESTRATION/g,
};
const count = (text: string, block: RegExp) => text.match(block)?.length ?? 0;
const size = (text: string, block: RegExp) =>
  (text.match(block) ?? []).reduce((total, part) => total + part.length, 0);

async function turn(adapter: FakeAdapter, during?: () => void) {
  await until(() => !!adapter.sessions.at(-1)?.wait);
  const native = adapter.sessions.at(-1)!;
  const wait = native.wait!;
  during?.();
  native.wait = undefined;
  wait.resolve({ text: "Continue?", status: "completed" });
}

test("handoff and goal reach each native session once", async () => {
  const f = await fixture();
  const workspace = await loadWorkspace(f.repo);
  const path = join(f.directory, "budget/db");
  const adapters = fakeAdapters();
  adapters.codex.hold = adapters.claude.hold = true;
  let core = createCoordinator(new Store(path), workspace, adapters);
  const id = core.conversation.id;
  const send = async (
    adapter: FakeAdapter,
    text: string,
    ...turns: ((() => void) | undefined)[]
  ) => {
    const sent = core.send(text);
    for (const during of turns) {
      await turn(adapter, during);
      await Bun.sleep(5);
    }
    await sent;
  };
  try {
    await core.configure({ mode: "goal" });
    await send(adapters.codex, "OBJECTIVE_MARK " + "detail ".repeat(300), undefined);
    await send(adapters.codex, "Second request", undefined);
    await send(
      adapters.codex,
      "Third request",
      () =>
        core.updateGoalSteps(core.main.id, [
          { title: "STEP_MARK", status: "in_progress" },
        ]),
      undefined,
    );
    await core.switch("claude");
    await send(adapters.claude, "After the switch", undefined);
    const first = adapters.claude.sessions.at(-1)!;
    await core.shutdown();
    core = createCoordinator(new Store(path), workspace, adapters, { resumeId: id });
    await send(adapters.claude, "After reopening", undefined);
    const resumed = adapters.claude.sessions.at(-1)!;

    const sessions = [...adapters.codex.sessions, ...adapters.claude.sessions];
    const instructions = sessions.map((s) => s.options.instructions!);
    const prompts = sessions.flatMap((s) => s.prompts);
    const all = [...instructions, ...prompts].join("\n");
    if (process.env.PROMPT_BUDGET) {
      const row = (chars: number) => ({ chars, tokens: Math.round(chars / 4) });
      console.table({
        instructions: row(instructions.join("").length),
        handoff: row(size(all, blocks.handoff)),
        goal: row(size(all, blocks.goal)),
        orchestration: row(size(all, blocks.orchestration)),
        prompts: row(prompts.join("").length),
        total: row(instructions.join("").length + prompts.join("").length),
      });
    }

    expect(prompts).toHaveLength(6);
    expect(resumed.options.resume).toBe(first.session.id);
    for (const text of instructions) {
      expect(count(text, blocks.handoff)).toBe(0);
      expect(count(text, blocks.goal)).toBe(0);
    }
    const [codex, claude] = [adapters.codex.sessions[0]!, first];
    expect(codex.prompts.map((p) => count(p, blocks.goal))).toEqual([1, 0, 0, 1]);
    expect(claude.prompts.map((p) => count(p, blocks.handoff))).toEqual([1]);
    expect(count(claude.prompts[0]!, blocks.goal)).toBe(1);
    expect(codex.prompts.map((p) => count(p, blocks.handoff))).toEqual([1, 0, 0, 0]);
    const again = resumed.prompts[0]!;
    expect(count(again, blocks.goal)).toBe(0);
    expect(again).not.toContain("OBJECTIVE_MARK");
    expect(all).not.toContain("Native turns");
  } finally {
    await core.shutdown();
    await f.cleanup();
  }
});

test("an engine that could not resume gets the whole handoff, also after a native command", async () => {
  const f = await fixture();
  const workspace = await loadWorkspace(f.repo);
  const path = join(f.directory, "budget/db");
  const adapters = fakeAdapters();
  let core = createCoordinator(new Store(path), workspace, adapters);
  const id = core.conversation.id;
  try {
    await core.send("EARLIER_REQUEST");
    await core.shutdown();
    const open = adapters.codex.open.bind(adapters.codex);
    adapters.codex.open = (options, sink) =>
      open({ ...options, resume: undefined }, sink);
    core = createCoordinator(new Store(path), workspace, adapters, { resumeId: id });
    await core.send("/status", true);
    await core.send("Next request");
    await core.send("One more");
    const prompts = adapters.codex.sessions.at(-1)!.prompts;
    expect(prompts[0]).toBe("/status");
    expect(prompts[1]).toContain("EARLIER_REQUEST");
    expect(prompts[2]).not.toContain("CODEBUN HANDOFF");
  } finally {
    await core.shutdown();
    await f.cleanup();
  }
});

test("handoff keeps both ends and a recovery hint for each retained report, dropping oldest first", () => {
  const tasks = Array.from({ length: 8 }, (_, i) => ({
    id: `task-${i}`,
    name: `Agent${i}`,
    engine: "codex",
    state: "completed",
    rootId: "root",
    result: `START-${i} ${"x".repeat(5000)} END-${i}`,
  }));
  const text = conversationContext(
    {
      tasks,
      plan: "",
      conversation: { id: "c", workspace: { name: "w", folders: [] } },
      store: { messages: () => [], firstUserMessage: () => undefined },
    } as unknown as SessionOpeningContext,
    {} as Actor,
  );
  const kept = [...text.matchAll(/START-(\d)/g)].map((match) => match[1]);
  expect(kept).toEqual(["5", "6", "7"]);
  expect([...text.matchAll(/END-(\d)/g)].map(match => match[1])).toEqual(kept);
  expect(text.match(/get_context with task_id/g)).toHaveLength(3);
});

test("after the engine compacts its history, the next turn carries the handoff and goal again", async () => {
  const f = await fixture();
  const adapters = fakeAdapters();
  adapters.codex.hold = true;
  const core = createCoordinator(new Store(join(f.directory, "budget/db")), await loadWorkspace(f.repo), adapters);
  const send = async (text: string, during?: () => void) => {
    const sent = core.send(text);
    await turn(adapters.codex, during);
    await sent;
  };
  try {
    await core.configure({ mode: "goal" });
    await send("OBJECTIVE_MARK first");
    const native = adapters.codex.sessions.at(-1)!;
    await send("Second");
    expect(count(native.prompts[1]!, blocks.handoff)).toBe(0);
    expect(count(native.prompts[1]!, blocks.goal)).toBe(0);
    native.sink.emit({ type: "compacted" });
    await send("Third");
    expect(count(native.prompts[2]!, blocks.handoff)).toBe(1);
    expect(count(native.prompts[2]!, blocks.goal)).toBe(1);
    expect(native.prompts[2]).toContain("OBJECTIVE_MARK");
    await send("Fourth", () => native.sink.emit({ type: "compacted" }));
    await send("Fifth");
    expect(count(native.prompts[4]!, blocks.handoff)).toBe(1);
    expect(count(native.prompts[4]!, blocks.goal)).toBe(1);
    await send("Sixth");
    expect(count(native.prompts[5]!, blocks.handoff)).toBe(0);
    expect(count(native.prompts[5]!, blocks.goal)).toBe(0);
  } finally {
    await core.shutdown();
    await f.cleanup();
  }
});
