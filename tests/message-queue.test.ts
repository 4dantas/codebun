import { createCoordinator, type LocalCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { deferred } from "../src/adapters/engines/rpc";
import { OutcomeUnknownError } from "../src/domain/types";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture, until } from "./helpers";

async function setup() {
  const sandbox = await fixture();
  const path = join(sandbox.directory, "state/db");
  const workspace = await loadWorkspace(sandbox.repo);
  const adapters = fakeAdapters();
  adapters.codex.hold = true;
  const core = createCoordinator(new Store(path), workspace, adapters);
  return { ...sandbox, core, adapters, path, workspace };
}

test("messages arriving during a turn are delivered in order at native turn boundaries", async () => {
  const harness = await setup();
  try {
    const run = harness.core.submitMessage("First request");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    expect(await harness.core.submitMessage("Second request")).toBe(true);
    expect(await harness.core.submitMessage("Third request")).toBe(true);
    expect(native.prompts).toHaveLength(1);
    expect(harness.core.queuedMessages).toHaveLength(2);
    native.wait!.resolve({ text: "First result", status: "completed" });
    await until(() => native.prompts.length === 2);
    expect(native.prompts[1]).toContain("Second request");
    expect(harness.core.queuedMessages).toHaveLength(1);
    native.wait!.resolve({ text: "Second result", status: "completed" });
    await until(() => native.prompts.length === 3);
    expect(native.prompts[2]).toContain("Third request");
    native.wait!.resolve({ text: "Third result", status: "completed" });
    await run;
    expect(harness.core.queuedMessages).toHaveLength(0);
    expect(harness.adapters.codex.maxActive).toBe(1);
    expect(
      harness.core
        .messages()
        .filter((row) => row.role === "user")
        .map((row) => row.text),
    ).toEqual(["First request", "Second request", "Third request"]);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("interrupt and restart retain queued messages paused; removal and explicit resume are supported", async () => {
  const harness = await setup();
  let core = harness.core;
  try {
    const run = core.send("Working");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    await core.submitMessage("Keep this queued message");
    await core.submitMessage("Remove this queued message");
    core.removeQueuedMessage(core.queuedMessages[1]!.id);
    await core.stopMain();
    await run;
    expect(harness.adapters.codex.sessions[0]!.prompts).toHaveLength(1);
    expect(core.queuePaused).toBe(true);
    const id = core.conversation.id;
    await core.shutdown();
    core = createCoordinator(new Store(harness.path), harness.workspace, harness.adapters, { resumeId: id });
    expect(core.queuedMessages.map((row) => row.text)).toEqual([
      "Keep this queued message",
    ]);
    expect(core.queuePaused).toBe(true);
    expect(harness.adapters.codex.sessions).toHaveLength(1);
    harness.adapters.codex.hold = false;
    await core.resumeQueue();
    expect(harness.adapters.codex.sessions[1]!.prompts[0]).toContain(
      "Keep this queued message",
    );
    expect(core.queuedMessages).toHaveLength(0);
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
});

test("queued corrections take priority over automatic Goal continuation", async () => {
  const harness = await setup();
  try {
    await harness.core.switch("codex", { mode: "goal" });
    const run = harness.core.send("Persistent goal");
    const native = harness.adapters.codex.sessions[0]!;
    await until(() => !!native.wait);
    await harness.core.submitMessage("Use the new constraint");
    native.wait!.resolve({ text: "Partial", status: "completed" });
    await until(() => native.prompts.length === 2);
    expect(native.prompts[1]).toContain("Use the new constraint");
    expect(harness.core.conversation.goal?.objective).toBe("Persistent goal");
    harness.core.updateGoal(
      harness.core.main.id,
      "complete",
      "Validated with the constraint",
    );
    native.wait!.resolve({ text: "Done", status: "completed" });
    await run;
    expect(native.prompts).toHaveLength(2);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("failed reconnect keeps an unsent queue item for retry", async () => {
  const harness = await setup();
  try {
    harness.core.queuedMessages.push({
      id: "pending",
      text: "Must survive failed login",
    });
    harness.adapters.codex.failOpen = true;
    await harness.core.resumeQueue();
    expect(harness.core.queuedMessages[0]?.text).toBe("Must survive failed login");
    expect(harness.core.queuePaused).toBe(true);
    harness.adapters.codex.failOpen = false;
    harness.adapters.codex.hold = false;
    await harness.core.resumeQueue();
    expect(harness.core.queuedMessages).toHaveLength(0);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("an uncertain native result never redispatches the queue or duplicates a newly accepted message", async () => {
  const harness = await setup();
  try {
    harness.core.queuedMessages.push({ id: "pending", text: "Pending" });
    harness.core.main.state = "unknown";
    harness.core.queuePaused = true;
    expect(await harness.core.submitMessage("Next request")).toBe(true);
    expect(harness.core.queuedMessages.map((row) => row.text)).toEqual([
      "Pending",
      "Next request",
    ]);
    expect(harness.adapters.codex.sessions).toHaveLength(0);
    await expect(harness.core.resumeQueue()).rejects.toThrow("reconcile");
    expect(harness.core.queuedMessages).toHaveLength(2);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("steering goes into the running turn and the chat at once, past the queue", async () => {
  const harness = await setup();
  try {
    const run = harness.core.submitMessage("Working");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    await harness.core.submitMessage("Queued meanwhile");
    expect(await harness.core.steer("More agents")).toBe(true);
    expect(native.steered).toEqual(["More agents"]);
    expect(harness.core.queuedMessages.map((row) => row.text)).toEqual(["Queued meanwhile"]);
    expect(harness.core.messages().filter((row) => row.role === "user").map((row) => row.text))
      .toEqual(["Working", "More agents"]);
    native.wait!.resolve({ text: "Done", status: "completed" });
    await until(() => native.prompts.length === 2);
    expect(native.prompts[1]).toContain("Queued meanwhile");
    expect(native.prompts[1]).not.toContain("More agents");
    native.wait!.resolve({ text: "Done too", status: "completed" });
    await run;
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("an engine that cannot steer gets an ordinary message, queued behind the turn", async () => {
  const harness = await setup();
  harness.adapters.codex.steerable = false;
  try {
    const run = harness.core.submitMessage("Working");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    expect(await harness.core.steer("More agents")).toBe(true);
    expect(harness.core.queuedMessages.map((row) => row.text)).toEqual(["More agents"]);
    native.wait!.resolve({ text: "Done", status: "completed" });
    await until(() => native.prompts.length === 2);
    expect(native.prompts[1]).toContain("More agents");
    native.wait!.resolve({ text: "Done too", status: "completed" });
    await run;
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("steering an idle principal starts a turn like any message", async () => {
  const harness = await setup();
  harness.adapters.codex.hold = false;
  try {
    expect(await harness.core.steer("More agents")).toBe(true);
    expect(harness.adapters.codex.sessions[0]!.prompts[0]).toContain("More agents");
    expect(harness.adapters.codex.sessions[0]!.steered).toEqual([]);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

const userRows = (core: LocalCoordinator) =>
  core.messages().filter((row) => row.role === "user").map((row) => row.text);

test("a steered message is in the chat before the answer to it streams", async () => {
  const harness = await setup();
  harness.adapters.codex.steerReply = "Answer to it";
  harness.adapters.codex.steerAnswer = () => Bun.sleep(30);
  try {
    const run = harness.core.submitMessage("Working");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    harness.adapters.codex.sessions[0]!.sink.emit({ type: "text", text: "Before it" });
    await harness.core.steer("More agents");
    const rows = harness.core.messages().filter((row) => row.role !== "system").map((row) => row.text);
    expect(rows.indexOf("More agents")).toBeLessThan(rows.indexOf("Answer to it"));
    expect(rows.indexOf("Before it")).toBeLessThan(rows.indexOf("More agents"));
    harness.adapters.codex.sessions[0]!.wait!.resolve({ text: "Done", status: "completed" });
    await run;
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("an unconfirmed steer is not sent again", async () => {
  const harness = await setup();
  harness.adapters.codex.steerAnswer = async () => {
    throw new OutcomeUnknownError("no answer");
  };
  try {
    const run = harness.core.submitMessage("Working");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    expect(await harness.core.steer("More agents")).toBe(true);
    expect(harness.core.queuedMessages).toHaveLength(0);
    native.wait!.resolve({ text: "Done", status: "completed" });
    await run;
    expect(native.prompts).toHaveLength(1);
    expect(userRows(harness.core)).toEqual(["Working", "More agents"]);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a steer refused late runs next once, shown once; after a stop it waits", async () => {
  const harness = await setup();
  try {
    let answer = deferred<void>();
    harness.adapters.codex.steerAnswer = () => answer.promise;
    const run = harness.core.submitMessage("Working");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    const steering = harness.core.steer("More agents");
    native.wait!.resolve({ text: "Done", status: "completed" });
    await run;
    answer.reject(new Error("no turn"));
    await until(() => native.prompts.length === 2 && !!native.wait);
    expect(native.prompts[1]).toContain("More agents");
    native.wait!.resolve({ text: "Done again", status: "completed" });
    await steering;
    expect(userRows(harness.core)).toEqual(["Working", "More agents"]);

    answer = deferred<void>();
    const again = harness.core.submitMessage("Next work");
    await until(() => native.prompts.length === 3);
    const late = harness.core.steer("Even more");
    await harness.core.stopMain();
    await again;
    answer.reject(new Error("no turn"));
    await late;
    expect(harness.core.queuePaused).toBe(true);
    expect(harness.core.queuedMessages.map((row) => row.text)).toEqual(["Even more"]);
    expect(native.prompts).toHaveLength(3);
    expect(userRows(harness.core).filter((text) => text === "Even more")).toHaveLength(1);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a steer refused while the turn still runs goes next, without a second chat row", async () => {
  const harness = await setup();
  harness.adapters.codex.steerAnswer = async () => {
    throw new Error("refused");
  };
  try {
    const run = harness.core.submitMessage("Working");
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    const native = harness.adapters.codex.sessions[0]!;
    await harness.core.submitMessage("Queued meanwhile");
    await harness.core.steer("More agents");
    expect(harness.core.queuedMessages.map((row) => row.text)).toEqual(["More agents", "Queued meanwhile"]);
    native.wait!.resolve({ text: "Done", status: "completed" });
    await until(() => native.prompts.length === 2);
    expect(native.prompts[1]).toContain("More agents");
    native.wait!.resolve({ text: "Done", status: "completed" });
    await until(() => native.prompts.length === 3);
    native.wait!.resolve({ text: "Done", status: "completed" });
    await run;
    expect(userRows(harness.core)).toEqual(["Working", "More agents", "Queued meanwhile"]);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a queued message whose turn fails after being recorded is not recorded again on resume", async () => {
  const harness = await setup();
  try {
    harness.core.queuedMessages.push({ id: "pending", text: "Only once" });
    const failing = harness.core.resumeQueue();
    await until(() => !!harness.adapters.codex.sessions[0]?.wait);
    harness.adapters.codex.sessions[0]!.wait!.reject(new Error("The agent process exited"));
    await failing;
    expect(harness.core.queuePaused).toBe(true);
    expect(harness.core.queuedMessages.map((row) => row.text)).toEqual(["Only once"]);
    expect(harness.adapters.codex.sessions).toHaveLength(1);
    harness.adapters.codex.hold = false;
    await harness.core.resumeQueue();
    expect(harness.adapters.codex.sessions[1]!.prompts[0]).toContain("Only once");
    expect(userRows(harness.core)).toEqual(["Only once"]);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a later queued message whose turn fails goes back to the queue instead of being skipped", async () => {
  const harness = await setup();
  try {
    harness.core.queuedMessages.push({ id: "a", text: "First" }, { id: "b", text: "Second" }, { id: "c", text: "Third" });
    const running = harness.core.resumeQueue();
    const session = () => harness.adapters.codex.sessions[0];
    await until(() => session()?.prompts.length === 1 && !!session()?.wait);
    session()!.wait!.resolve({ status: "completed", text: "done" });
    await until(() => session()?.prompts.length === 2);
    session()!.wait!.reject(new Error("The agent process exited"));
    await running;
    expect(harness.core.queuePaused).toBe(true);
    expect(harness.core.queuedMessages.map((row) => row.text)).toEqual(["Second", "Third"]);
    harness.adapters.codex.hold = false;
    await harness.core.resumeQueue();
    expect(userRows(harness.core)).toEqual(["First", "Second", "Third"]);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
