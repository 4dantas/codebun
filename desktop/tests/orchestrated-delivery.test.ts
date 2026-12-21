import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  defaultExecutionSettings,
  type MachineHealth,
} from "../../src/domain/execution-settings";
import type { Task } from "../../src/domain/types";
import {
  eligibleRemotes,
  selectDelegateTarget,
  hasExecutionSlot,
} from "../src/host/execution/placement";
import { inspectSnapshot } from "../src/host/execution/project";
import { projectDigest } from "../src/host/execution/recovery";
import {
  readReceipt,
  recoverReply,
  saveReceipt,
} from "../src/host/execution/receipts";
import { remoteAction } from "../src/host/execution/principal";

const configured = {
  ...defaultExecutionSettings,
  mode: "isolated" as const,
  remoteTargets: ["a", "b", "c"],
};
const ready: MachineHealth = {
  checkedAt: Date.now(),
  latencyMs: 50,
  status: "online",
  cpus: 4,
  freeMiB: 5000,
  engines: ["codex"],
};
const machines = [
  {
    id: "a",
    name: "offline",
    health: { ...ready, status: "offline" as const },
  },
  { id: "b", name: "heavy", health: { ...ready, load: 1.5 } },
  { id: "c", name: "available", health: { ...ready, load: 0.2 } },
];
const queued = {
  id: "queued",
  state: "queued",
  engine: "codex",
  isolated: true,
} as Task;

test("routing observes provider, load and concurrency limits, then releases the slot", () => {
  expect(eligibleRemotes(configured, machines, "claude")).toEqual([]);
  expect(eligibleRemotes(configured, machines, "codex")).toEqual(["b", "c"]);
  expect(selectDelegateTarget(queued, configured, machines, [])).toBe("c");
  const running: Task[] = ["b", "c"].map((id) => ({
    ...queued,
    id,
    state: "running",
    executionTarget: id,
  }));
  expect(hasExecutionSlot(queued, configured, machines, running)).toBeFalse();
  running[0]!.state = "completed";
  expect(hasExecutionSlot(queued, configured, machines, running)).toBeTrue();
  expect(selectDelegateTarget(queued, configured, machines, running)).toBe("b");
});

test("snapshot integrity rejects missing source, explicitly requested assets and recipe inputs", () => {
  const files = { "main.ts": "YWJj" };
  expect(
    inspectSnapshot({ files, omitted: ["movie.mp4"] }, [], "compile"),
  ).toBe(3);
  expect(() =>
    inspectSnapshot({ files, omitted: ["missing.ts"] }, [], ""),
  ).toThrow("missing.ts");
  expect(() =>
    inspectSnapshot({ files, omitted: ["movie.mp4"] }, [], "read movie.mp4"),
  ).toThrow("movie.mp4");
  expect(() =>
    inspectSnapshot({ files, omitted: [] }, ["package.json"], ""),
  ).toThrow("package.json");
  expect(projectDigest(files)).not.toBe(projectDigest({ "main.ts": "ZGVm" }));
  expect(
    projectDigest({ ...files, ".codebun-attachments/1-a.txt": "YWJj" }),
  ).toBe(projectDigest(files));
});

test("remote orchestration rejects unsolicited text, unknown operations and permission overrides", () => {
  const nonce = crypto.randomUUID();
  const request = {
    action: "delegate",
    tasks: [{ task: "implement", prompt: "work" }],
  };
  const envelope = JSON.stringify({ codebun: nonce, request });
  expect(remoteAction(envelope, nonce)?.action).toBe("delegate");
  const scopedTask = {
    task: "implement", prompt: "Use the shared interface", editing: true,
    requires_applied: ["contract"], write_paths: ["src/ui"],
  };
  const scoped = JSON.stringify({ codebun: nonce, request: { action: "delegate", tasks: [scopedTask] } });
  expect(remoteAction(scoped, nonce)).toMatchObject({ tasks: [scopedTask] });
  expect(remoteAction(envelope, crypto.randomUUID())).toBeUndefined();
  expect(remoteAction("Example " + envelope, nonce)).toBeUndefined();
  expect(
    remoteAction(
      JSON.stringify({
        codebun: nonce,
        request: { ...request, credentials: true },
      }),
      nonce,
    ),
  ).toMatchObject({
    action: "invalid",
    problem: expect.stringContaining("credentials"),
  });
  expect(
    remoteAction(
      JSON.stringify({
        codebun: nonce,
        request: { action: "run", command: "true" },
      }),
      nonce,
    )?.action,
  ).toBe("invalid");
});

test("receipts survive reconnect, permit only a private bounded lookup and expire", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-receipt-"));
  const key = crypto.randomUUID();
  try {
    expect(await readReceipt(key, directory)).toBeNull();
    await saveReceipt(key, { text: "finished" }, directory);
    expect((await stat(join(directory, key))).mode & 0o777).toBe(0o600);
    const signal = new AbortController().signal;
    const recovered = await recoverReply(
      () => readReceipt(key, directory),
      signal,
    );
    expect(recovered).toEqual({ text: "finished" });
    await expect(readReceipt("../invalid", directory)).rejects.toThrow();
    await utimes(join(directory, key), new Date(0), new Date(0));
    expect(await readReceipt(key, directory)).toBeNull();
    await expect(
      recoverReply(() => Promise.resolve(null), AbortSignal.abort()),
    ).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
