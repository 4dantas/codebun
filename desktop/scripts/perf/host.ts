import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host } from "../../src/host/host";
import { Store } from "../../../src/adapters/storage/store";
import { FakeAdapter } from "../../../tests/helpers";
import type { EventSink, SessionOptions } from "../../../src/domain/types";

const source = process.argv[2];
if (!source)
  throw new Error(
    "usage: bun scripts/perf/host.ts <copy of codebun.db> [conversation id]",
  );
const selected = process.env.SCENARIO
  ? new RegExp(process.env.SCENARIO)
  : undefined;
const byteSize = (payload: unknown) =>
  Buffer.byteLength(JSON.stringify(payload) ?? "");
const scratchDirectory = mkdtempSync(join(tmpdir(), "codebun-perf-"));
const statePath = join(scratchDirectory, "db");
cpSync(source, statePath);

let conversation = process.argv[3];
let workspace = "";
{
  const db = new Database(statePath);
  conversation ??= (
    db
      .query(
        "SELECT conversation_id AS id FROM messages GROUP BY 1 ORDER BY count(*) DESC LIMIT 1",
      )
      .get() as { id: string }
  ).id;
  const saved = JSON.parse(
    (
      db
        .query("SELECT conversation_json AS data FROM conversations WHERE id=?")
        .get(conversation) as { data: string }
    ).data,
  );
  workspace = saved.workspace.source || saved.workspace.folders[0].path;
  db.query("DELETE FROM preferences WHERE key LIKE 'lease:%'").run();
  db.close();
  const store = new Store(statePath);
  for (let i = 0; i < Number(process.env.TASKS ?? 30); i++)
    store.saveTask({
      id: `perf-task-${i}`,
      conversationId: conversation,
      parentId: "principal",
      engine: "claude",
      rootId: "r",
      prompt: "p".repeat(2500),
      depth: 1,
      state: "completed",
      editing: false,
      generation: 0,
      result: "r".repeat(3000),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  store.close();
}

class Scripted extends FakeAdapter {
  script: (sink: EventSink) => Promise<void> = async () => {};
  async open(options: SessionOptions, sink: EventSink) {
    const session = await super.open(options, sink);
    session.turn = async () => {
      await this.script(sink);
      return { text: "done", status: "completed" };
    };
    return session;
  }
}
const native = {
  codex: new Scripted("codex"),
  claude: new Scripted("claude"),
  antigravity: new Scripted("antigravity"),
  cursor: new Scripted("cursor"),
};

const emitted = new Map<string, { count: number; bytes: number }>();
const host = new Host({
  version: "perf",
  invocation: { command: "true", args: [] },
  emit: (name, payload) => {
    const totals = emitted.get(name) ?? { count: 0, bytes: 0 };
    emitted.set(name, totals);
    totals.count++;
    totals.bytes += byteSize(payload);
  },
  pickFolder: async () => undefined,
  pickFiles: async () => [],
  window: () => {},
  openExternal: () => {},
  newWindow: () => {},
  zoom: () => {},
  statePath,
  native,
  workspace,
  loginCommand: () => ({ command: "true", args: [] }),
  rtk: { executable: null, home: scratchDirectory },
  voice: {
    voiceSupported: () => false,
    voiceInstalled: () => false,
    voiceDownloadSize: () => 0,
    otherRecognition: () => false,
  },
});
let startedAt = performance.now();
await host.start();
await Promise.resolve(host.handlers.sessionOpen({ id: conversation })).catch(
  () => {},
);
host.plugins.setConnected("claude", true);
console.log(`start: ${(performance.now() - startedAt).toFixed(0)} ms`);

const elapsedByStep = new Map<string, number>();
let pushes = 0;
let statements = 0;
for (const name of ["push", "snapshot", "delta", "transcript"] as const) {
  const target = host as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const original = target[name]!.bind(host);
  target[name] = (...stepArguments) => {
    const from = performance.now();
    try {
      return original(...stepArguments);
    } finally {
      elapsedByStep.set(
        name,
        (elapsedByStep.get(name) ?? 0) + performance.now() - from,
      );
      if (name === "push") pushes++;
    }
  };
}
const db = host.core.store.db;
const query = db.query.bind(db);
db.query = ((text: string) => (statements++, query(text))) as typeof db.query;

startedAt = performance.now();
const first = await host.handlers.ready(undefined);
console.log(
  `ready: ${(performance.now() - startedAt).toFixed(1)} ms, snapshot ${byteSize(first.snapshot)} B (${first.snapshot.tasks.length} tasks), ${first.transcript.rows.length} rows ${byteSize(first.transcript)} B`,
);

async function scenario(
  name: string,
  script: (sink: EventSink) => Promise<void>,
) {
  if (selected && !selected.test(name)) return;
  elapsedByStep.clear();
  emitted.clear();
  pushes = statements = 0;
  native.claude.script = script;
  const cpuBefore = process.cpuUsage();
  const from = performance.now();
  host.handlers.submit({ text: `perf: ${name}`, attachments: [] });
  await Bun.sleep(50);
  while (host.core.main.busy) await Bun.sleep(20);
  await Bun.sleep(100);
  const wall = performance.now() - from;
  const cpuUsed = process.cpuUsage(cpuBefore);
  const perPush = (label: string) =>
    ((elapsedByStep.get(label) ?? 0) / Math.max(1, pushes)).toFixed(2);
  console.log(
    `\n${name}: ${pushes} pushes in ${(wall / 1000).toFixed(1)} s, ${((cpuUsed.user + cpuUsed.system) / 10 / wall).toFixed(1)}% of a core\n` +
      `  per push: ${perPush("push")} ms (snapshot ${perPush("snapshot")}, delta ${perPush("delta")}, transcript ${perPush("transcript")}), ${(statements / Math.max(1, pushes)).toFixed(1)} SQL\n  ` +
      [...emitted]
        .map(
          ([event, { count, bytes }]) =>
            `${event} ${count}× ${Math.round(bytes / count)} B`,
        )
        .join(", "),
  );
}

const words =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do".split(" ");
const text = (seconds: number) => async (sink: EventSink) => {
  const end = performance.now() + seconds * 1000;
  for (let i = 0; performance.now() < end; i++) {
    sink.emit({
      type: "text",
      text: words[i % words.length] + (i % 40 ? " " : "\n\n"),
    });
    await Bun.sleep(14);
  }
};
await scenario("streamed answer, 6 s", text(6));
await scenario("streamed answer, 20 s", text(20));
await scenario("60 tool steps", async (sink) => {
  for (let i = 0; i < 60; i++) {
    sink.emit({
      type: "tool",
      id: `t${i}`,
      title: `Read file-${i}.ts`,
      state: "running",
      kind: "read",
      target: `src/file-${i}.ts`,
    });
    await Bun.sleep(25);
    sink.emit({ type: "tool", id: `t${i}`, title: "", state: "completed" });
    await Bun.sleep(25);
  }
});
await scenario("60 usage events", async (sink) => {
  for (let i = 0; i < 60; i++) {
    sink.emit({
      type: "usage",
      usage: { inputTokens: 1000 + i, outputTokens: i },
    });
    await Bun.sleep(50);
  }
});
await scenario("60 changes to one task", async () => {
  const core = host.core as unknown as {
    tasks: { result?: string }[];
    saveTask(task: unknown): void;
  };
  const task = core.tasks[0];
  if (!task) return;
  for (let i = 0; i < 60; i++) {
    task.result = `step ${i}`;
    core.saveTask(task);
    await Bun.sleep(50);
  }
});
await scenario("a turn with nothing arriving, 3 s", () => Bun.sleep(3000));

await host.shutdown();
rmSync(scratchDirectory, { recursive: true, force: true });
process.exit(0);
