import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudePromptStream } from "../src/adapters/engines/claude-metadata";
import { ClaudeTurns } from "../src/adapters/engines/claude-turns";
import { runControlOperation } from "../src/adapters/mcp/control-operations";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { exhaustedLimit } from "../src/application/goal-verification";
import { createCoordinator } from "../src/composition/local-coordinator";
import { startGoal } from "../src/domain/goal";
import { fakeAdapters, fixture, until } from "./helpers";

async function openConversation() {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const path = join(sandbox.directory, "reports/db");
  const adapters = fakeAdapters();
  const core = createCoordinator(new Store(path), workspace, adapters);
  const close = async () => {
    await core.shutdown();
    await sandbox.cleanup();
  };
  const deliver = async (report: string) => {
    adapters.claude.hold = true;
    const task = await core.spawn(core.main.id, {
      engine: "claude",
      prompt: "Investigate",
    });
    await until(() => !!adapters.claude.sessions.at(-1)?.wait);
    const native = adapters.claude.sessions.at(-1)!;
    native.sink.emit({ type: "text", text: report });
    native.wait!.resolve({ text: report, status: "completed" });
    const finished = await core.waitTask(core.main.id, task.id);
    expect(finished.state).toBe("completed");
    return finished;
  };
  return { core, adapters, deliver, close, path, workspace };
}

const copies = (text: string, report: string) => text.split(report).length - 1;
const reportText = "UNIQUE_REPORT_" + "a".repeat(2300);

test("one report survives a handoff with a pending inbox and the transcript stays intact", async () => {
  const { core, adapters, deliver, close } = await openConversation();
  try {
    await core.send("Start");
    await deliver(reportText);
    const native = adapters.codex.sessions[0]!;
    const history = () =>
      core.store
        .messages(core.conversation.id)
        .filter((message) => message.text === reportText);
    const original = history();
    expect(original).toHaveLength(2);
    expect(copies(core.context(core.main), reportText)).toBe(1);
    native.sink.emit({ type: "compacted" });
    await core.send("Continue");
    const prompt = native.prompts.at(-1)!;
    expect(copies(prompt, reportText)).toBe(1);
    expect(prompt.length).toBeLessThan(3500);
    expect(history()).toEqual(original);
    await core.send("Continue again");
    expect(native.prompts.at(-1)).not.toContain(reportText);
    expect(copies(core.context(core.main), reportText)).toBe(1);
  } finally {
    await close();
  }
});

test("waiting consumes only the requested notice even for identical report bodies", async () => {
  const { core, deliver, close } = await openConversation();
  try {
    await core.send("Start");
    const first = await deliver(reportText);
    const second = await deliver(reportText);
    const response = await runControlOperation(
      core,
      core.main.id,
      "wait_agent",
      { task_id: first.id },
    );
    expect(response).toMatchObject({ result: reportText });
    expect(core.main.inbox).toHaveLength(1);
    expect(core.main.inbox[0]).toContain(second.id);
    expect(copies(core.context(core.main), reportText)).toBe(2);
    core.store.addMessage(
      core.conversation.id,
      core.main.id,
      { role: "user", content: reportText },
    );
    expect(copies(core.context(core.main), reportText)).toBe(3);
  } finally {
    await close();
  }
});

const longReport =
  "BEGIN_" +
  "a".repeat(2993) +
  "🦊KEY_EVIDENCE" +
  "b".repeat(5000) +
  "_FINAL_CHECK";

test("shared reports are scoped, recoverable across emoji boundaries and unavailable to siblings", async () => {
  const { core, adapters, deliver, close } = await openConversation();
  try {
    await core.send("PRIVATE_PARENT");
    const source = await deliver(longReport);
    const principal = core.main.id;
    expect(core.main.inbox[0]).toContain("_FINAL_CHECK");
    expect(core.main.inbox[0]).not.toContain("KEY_EVIDENCE");
    adapters.antigravity.hold = true;
    const shared = (await runControlOperation(core, principal, "spawn_agent", {
      prompt: "Use selected evidence",
      engine: "antigravity",
      context_task_ids: [source.id, source.id],
    })) as { id: string };
    await until(() => !!adapters.antigravity.sessions[0]?.wait);
    const prompt = adapters.antigravity.sessions[0]!.prompts[0]!;
    expect(copies(prompt, "BEGIN_")).toBe(1);
    expect(prompt).toContain("_FINAL_CHECK");
    expect(prompt).not.toContain("KEY_EVIDENCE");
    expect(prompt).not.toContain("PRIVATE_PARENT");
    const context = core.context(core.actor(shared.id));
    expect(copies(context, "Use selected evidence")).toBe(1);
    expect(context).not.toContain("PRIVATE_PARENT");
    const read = (actorId: string, offset: number) =>
      runControlOperation(core, actorId, "get_context", {
        task_id: source.id,
        offset,
      }) as Promise<{ text: string; next_offset?: number }>;
    let recovered = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = await read(shared.id, offset);
      expect(page.text.length).toBeLessThanOrEqual(3000);
      expect(page.text).not.toMatch(/[\uD800-\uDBFF]$/);
      recovered += page.text;
      offset = page.next_offset;
    }
    expect(recovered).toBe(longReport);
    await expect(read(shared.id, 3000)).rejects.toThrow();
    await expect(read(shared.id, -1)).rejects.toThrow();
    await expect(
      core.spawn(principal, {
        task: "review",
        prompt: "Independent",
        contextTaskIds: [source.id],
      }),
    ).rejects.toThrow();
    await expect(
      core.spawn(principal, { prompt: "Invalid", contextTaskIds: [shared.id] }),
    ).rejects.toThrow();
    const granted = core.tasks.find((candidate) => candidate.id === source.id)!;
    granted.discarded = true;
    await expect(read(shared.id, 0)).rejects.toThrow();
    granted.discarded = false;
    await core.interruptTask(shared.id);
    const sibling = await core.spawn(principal, {
      engine: "claude",
      prompt: "Independent",
      fresh: true,
    });
    await until(() => !!adapters.claude.sessions[1]?.wait);
    await expect(read(sibling.id, 0)).rejects.toThrow();
    await expect(
      core.spawn(sibling.id, { prompt: "Leak", contextTaskIds: [source.id] }),
    ).rejects.toThrow();
    await core.interruptTask(sibling.id);
  } finally {
    await close();
  }
});

test("Claude cache counters remain subsets of input when enforcing Goal budgets", async () => {
  const { core, close } = await openConversation();
  try {
    await core.switch("claude");
    await core.configure({ mode: "goal" });
    const goal = {
      ...startGoal("Verify", new Date()),
      budget: { maxTokens: 150 },
    };
    core.conversation.goal = goal;
    const turns = new ClaudeTurns(
      core.sink(core.main),
      new ClaudePromptStream(),
    );
    const usage = {
      type: "result",
      subtype: "success",
      total_cost_usd: 0,
      modelUsage: {
        sonnet: {
          inputTokens: 10,
          cacheReadInputTokens: 80,
          cacheCreationInputTokens: 10,
          outputTokens: 20,
          costUSD: 0,
        },
      },
    };
    await turns.consume([usage, usage] as unknown as Query);
    await core.flush();
    expect(core.conversation.goal.tokens).toBe(120);
    expect(exhaustedLimit(goal)).toBeUndefined();
  } finally {
    await close();
  }
});

test("pending reports survive an engine switch once and remain retrievable after restart", async () => {
  const { core, adapters, path, workspace, deliver, close } =
    await openConversation();
  try {
    await core.send("Start");
    const source = await deliver(longReport);
    await core.switch("antigravity");
    await core.send("Continue in new engine");
    const prompt = adapters.antigravity.sessions.at(-1)!.prompts[0]!;
    expect(copies(prompt, "BEGIN_")).toBe(1);
    expect(copies(prompt, "_FINAL_CHECK")).toBe(1);
    expect(prompt).not.toContain("KEY_EVIDENCE");
    const conversationId = core.conversation.id;
    await core.shutdown();
    const reopened = createCoordinator(
      new Store(path),
      workspace,
      adapters,
      { resumeId: conversationId },
    );
    try {
      const page = await runControlOperation(
        reopened,
        reopened.main.id,
        "get_context",
        {
          task_id: source.id,
          offset: 2999,
          limit: 14,
        },
      );
      expect(page).toMatchObject({ text: "🦊KEY_EVIDENCE", next_offset: 3013 });
      const preview = (await runControlOperation(
        reopened,
        reopened.main.id,
        "wait_agent",
        { task_id: source.id, preview: true },
      )) as { result: string };
      expect(preview.result).toContain("get_context");
      expect(preview.result).not.toContain("KEY_EVIDENCE");
      const original = await runControlOperation(
        reopened,
        reopened.main.id,
        "wait_agent",
        { task_id: source.id },
      );
      expect(original).toMatchObject({ result: longReport });
    } finally {
      await reopened.shutdown();
    }
  } finally {
    await close();
  }
});

test("report grants reject other project roots and still allow independent work without a grant", async () => {
  const { core, deliver, close } = await openConversation();
  try {
    const source = await deliver("Scoped evidence");
    const workspace = core.conversation.workspace;
    const otherRoot = {
      ...workspace.folders[0]!,
      id: "other-root",
      name: "other",
    };
    workspace.folders.push(otherRoot);
    const principal = core.main.id;
    await expect(
      core.spawn(principal, {
        rootId: otherRoot.id,
        prompt: "Unrelated project",
        contextTaskIds: [source.id],
      }),
    ).rejects.toThrow();
    await expect(
      core.spawn(principal, {
        prompt: "Invalid",
        contextTaskIds: Array(5).fill(source.id),
      }),
    ).rejects.toThrow();
    expect(core.tasks).toHaveLength(1);
    const independent = await core.spawn(principal, {
      engine: "codex",
      rootId: otherRoot.id,
      prompt: "Unrelated project",
    });
    const finished = await core.waitTask(principal, independent.id);
    expect(finished.state).toBe("completed");
    expect(finished.contextTaskIds).toBeUndefined();
  } finally {
    await close();
  }
});
