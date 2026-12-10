import { expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { t } from "../../src/i18n/core";
import { Host } from "../src/host/host";
import type { HostContext, FeatureService } from "../src/features/api/host";
import { defineFeature } from "../src/features/api/manifest";
import hello from "../src/features/hello/manifest";
import type { Events } from "../src/contracts/protocol";

function probePlugin() {
  const life = { created: 0, disposed: 0 };
  let release: (() => void) | undefined;
  const service: FeatureService<any, any> = (context: HostContext<any>) => {
    life.created++;
    return {
      handlers: {
        ping: () => "pong",
        exec: (input: { cwd?: string }) =>
          context.exec(["sh", "-c", "pwd; echo err >&2; exit 3"], input),
        stream: () =>
          context.exec(
            [
              "bun",
              "-e",
              "process.stdout.write(await Bun.stdin.text()); process.stderr.write('fixture stderr')",
            ],
            {
              input: "fixture stdin",
              onOutput: (stream, text) =>
                context.emit("output", { stream, text }),
            },
          ),
        watch: (input: { path: string }) => {
          release = context.watch(input.path, (paths) =>
            context.emit("changed", paths),
          );
        },
        subscribe: () => {
          release = context.conversation.onChange(() => {});
        },
        release: () => release?.(),
        worktreeTasks: (input: { path: string }) =>
          context.worktreeTasks(input.path),
        rows: () => context.conversation.messages(10).length,
      },
      dispose: () => {
        life.disposed++;
      },
    };
  };
  return {
    life,
    entry: {
      manifest: defineFeature({
        id: "probe",
        name: { pt: "Sonda", en: "Probe" },
      }),
      service: async () => ({ default: service }),
    },
  };
}

async function setup() {
  const harness = await fixture();
  const events: { name: keyof Events; payload: any }[] = [];
  const probe = probePlugin();
  const windows: (string | undefined)[] = [];
  let helloMade = 0;
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    emit: (name, payload) => void events.push({ name, payload }),
    pickFolder: async () => undefined,
    pickFiles: async () => [],
    window: () => {},
    openExternal: () => {},
    newWindow: (path) => {
      windows.push(path);
    },
    zoom: () => {},
    statePath: join(harness.directory, "state/db"),
    native: fakeAdapters(),
    workspace: harness.repo,
    loginCommand: () => ({
      command: join(harness.directory, "no-login"),
      args: [],
    }),
    rtk: { executable: null, home: join(harness.directory, "home") },
    voice: {
      voiceSupported: () => false,
      voiceInstalled: () => false,
      voiceDownloadSize: () => 0,
      otherRecognition: () => false,
    },
    plugins: [
      {
        manifest: hello,
        service: async () => {
          helloMade++;
          return import("../src/features/hello/host");
        },
      },
      probe.entry,
    ],
  });
  await host.start();
  await host.handlers.ready(undefined);
  host.handlers.setLocale({ locale: "pt" });
  const call = (id: string, name: string, input?: unknown) =>
    host.handlers.plugin({ id, name, input });
  const pushed = (name: string) =>
    events
      .filter((event) => event.name === "plugin" && event.payload.name === name)
      .map((event) => event.payload.payload);
  const done = async () => {
    await host.shutdown();
    await harness.cleanup();
  };
  return {
    f: harness,
    host,
    probe,
    call,
    pushed,
    windows,
    made: () => helloMade,
    done,
  };
}

test("a manifest with a view or a settings section must name its icon, which the native screen needs", () => {
  const name = { pt: "Exemplo", en: "Example" };
  expect(() => defineFeature({ id: "example", name, view: {} })).toThrow(/no icon/);
  expect(() => defineFeature({ id: "example", name, settings: {} })).toThrow(/no icon/);
  expect(defineFeature({ id: "example", name, icon: "Zap", view: {} }).icon).toBe("Zap");
  expect(defineFeature({ id: "example", name }).icon).toBeUndefined();
});

test("a service is made on the first request, answers, pushes events, keeps its own preferences and refuses the unknown", async () => {
  const { host, call, pushed, made, done } = await setup();
  try {
    expect(host.snapshot().features).toEqual({ hello: true, probe: true });
    expect(made()).toBe(0);
    expect(await call("hello", "greet", { name: "Bruno" })).toEqual({
      text: "Olá, Bruno!",
      count: 1,
    });
    expect(await call("hello", "greet", { name: " " })).toEqual({
      text: "Olá, repo!",
      count: 2,
    });
    expect(made()).toBe(1);
    expect(pushed("greeted")).toEqual([
      { name: "Bruno", count: 1 },
      { name: "repo", count: 2 },
    ]);
    expect(host.core.store.preference("feature:hello:count")).toBe("2");
    await expect(call("hello", "nope")).rejects.toThrow(
      t("plugins.unknownRequest", { request: "hello.nope" }),
    );
    await expect(call("hello", "toString")).rejects.toThrow(
      t("plugins.unknownRequest", { request: "hello.toString" }),
    );
    await expect(call("nope", "greet")).rejects.toThrow(
      t("plugins.unknownRequest", { request: "nope" }),
    );
  } finally {
    await done();
  }
});

test("plugin subprocesses accept stdin and stream both outputs without losing their final result", async () => {
  const { call, pushed, done } = await setup();
  try {
    expect(await call("probe", "stream")).toEqual({
      code: 0,
      stdout: "fixture stdin",
      stderr: "fixture stderr",
    });
    expect(pushed("output")).toContainEqual({
      stream: "stdout",
      text: "fixture stdin",
    });
    expect(pushed("output")).toContainEqual({
      stream: "stderr",
      text: "fixture stderr",
    });
  } finally {
    await done();
  }
});

test("opening a workspace in a new window leaves this conversation and its workspace alone", async () => {
  const { f: testHost, host, windows, done } = await setup();
  try {
    const before = host.core.conversation;
    const path = join(testHost.directory, "other-workspace");
    await mkdir(path);
    await host.handlers.windowNew({ path });
    expect(windows).toEqual([await realpath(path)]);
    expect(host.core.conversation).toBe(before);
    await host.handlers.windowNew(undefined);
    expect(windows).toEqual([await realpath(path), undefined]);
  } finally {
    await done();
  }
});

test("turning a plugin off drops its service and refuses it; on again, it is made anew", async () => {
  const { host, call, probe, done } = await setup();
  try {
    expect(await call("probe", "ping")).toBe("pong");
    expect(probe.life).toEqual({ created: 1, disposed: 0 });
    host.handlers.featureEnable({ id: "probe", enabled: false });
    await until(() => probe.life.disposed === 1);
    expect(host.snapshot().features.probe).toBe(false);
    expect(host.core.store.preference("feature:probe")).toBe("0");
    await expect(call("probe", "ping")).rejects.toThrow(
      t("plugins.featureOff", { name: "Sonda" }),
    );
    host.handlers.featureEnable({ id: "probe", enabled: true });
    expect(await call("probe", "ping")).toBe("pong");
    expect(probe.life.created).toBe(2);
    expect(() =>
      host.handlers.featureEnable({ id: "nope", enabled: true }),
    ).toThrow();
  } finally {
    await done();
  }
});

test("a service idle for a while is dropped unless a subscription keeps it; another session drops them all", async () => {
  const { host, call, probe, done } = await setup();
  try {
    (host as any).features.idleMs = 40;
    await call("probe", "ping");
    await until(() => probe.life.disposed === 1);
    await call("probe", "subscribe");
    await Bun.sleep(120);
    expect(probe.life).toEqual({ created: 2, disposed: 1 });
    await call("probe", "release");
    await until(() => probe.life.disposed === 2);
    (host as any).features.idleMs = 60_000;
    await call("probe", "ping");
    await host.handlers.saveDraft({ text: "started", attachments: [] });
    await host.handlers.sessionNew(undefined);
    await until(() => probe.life.disposed === 3);
    expect(host.snapshot().features).toEqual({ hello: true, probe: true });
  } finally {
    await done();
  }
});

test("exec and watch stay inside the workspace and plugins read worktree tasks by path", async () => {
  const { f: testHost, host, call, pushed, done } = await setup();
  try {
    const root = await realpath(testHost.repo);
    expect(await call("probe", "exec", {})).toEqual({
      code: 3,
      stdout: `${root}\n`,
      stderr: "err\n",
    });
    await expect(call("probe", "exec", { cwd: ".." })).rejects.toThrow(
      t("composer.invalidPath"),
    );
    await mkdir(join(testHost.repo, "src"));
    await call("probe", "watch", { path: "src" });
    await writeFile(join(testHost.repo, "src/a.txt"), "1");
    await until(() => pushed("changed").length > 0);
    expect(pushed("changed").flat()).toContain("a.txt");
    await call("probe", "release");
    await expect(
      call("probe", "watch", { path: "../outside" }),
    ).rejects.toThrow(t("composer.invalidPath"));
    const task = {
      id: "tree-task",
      conversationId: host.core.conversation.id,
      engine: "codex",
      state: "running",
      prompt: "Inspect the worktree",
      name: "Probe",
      changeSet: { worktree: join(root, "tree") },
    };
    host.core.store.db
      .query("INSERT INTO tasks VALUES (?, ?, ?)")
      .run(task.id, task.conversationId, JSON.stringify(task));
    expect(
      await call("probe", "worktreeTasks", { path: join(root, "tree") }),
    ).toEqual([task]);
    expect(
      await call("probe", "worktreeTasks", { path: join(root, "other") }),
    ).toEqual([]);
    await expect(call("probe", "query", { sql: "SELECT 1" })).rejects.toThrow();
    expect(await call("probe", "rows")).toBe(0);
    host.core.store.db.query("DELETE FROM tasks WHERE id=?").run("tree-task");
  } finally {
    await done();
  }
});
