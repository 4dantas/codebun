import { afterEach, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fixture, fakeAdapters, until } from "../../tests/helpers";
import { Host } from "../src/host/host";
import type { RemoteRequest } from "../src/contracts/remote";
import type { SnapshotDelta } from "../src/contracts/protocol";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});
async function setup() {
  const harness = await fixture();
  cleanup.push(harness.cleanup);
  const second = join(harness.directory, "second");
  await mkdir(second);
  await Bun.write(
    join(harness.repo, "package.json"),
    '{"scripts":{"where":"bun -e \'console.log(process.cwd())\'"}}',
  );
  await Bun.write(
    join(second, "package.json"),
    '{"scripts":{"where":"bun -e \'console.log(process.cwd())\'"}}',
  );
  const workspace = join(harness.directory, "multi.code-workspace");
  await Bun.write(
    workspace,
    JSON.stringify({ folders: [{ path: harness.repo }, { path: second }] }),
  );
  const native = fakeAdapters();
  const changes: SnapshotDelta[] = [];
  const terminalData: { id: string; outputText: string }[] = [];
  const host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace,
    native,
    statePath: join(harness.directory, "state/db"),
    rtk: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    zoom() {},
    emit: (name, value) => {
      if (name === "snapshot") changes.push(value as SnapshotDelta);
      if (name === "terminalData")
        terminalData.push(value as (typeof terminalData)[number]);
    },
  });
  await host.start();
  cleanup.push(() => host.shutdown());
  host.plugins.setConnected("codex", true);
  await host.handlers.ready(undefined);
  const request = (name: RemoteRequest["name"], input?: unknown) =>
    host.remoteCall({
      name,
      input,
      conversationId: host.core.conversation.id,
      rootId: host.core.conversation.workspace.activeRootId,
    });
  return { f: harness, second, host, native, request, changes, terminalData };
}
test("project commands execute in the chosen workspace folder and preserve the active agent root", async () => {
  const { second, host, terminalData } = await setup();
  const active = host.core.conversation.workspace.activeRootId;
  const projects = await host.handlers.projectCommands(undefined);
  expect(projects).toHaveLength(2);
  const project = projects.find((root) => root.path === second)!;
  const terminal = await host.handlers.projectCommandRun({
    rootId: project.rootId,
    id: "package.json:where",
  });
  expect(terminal.hidden).toBe(true);
  await until(
    () =>
      host.snapshot().terminals.find((entry) => entry.id === terminal.id)
        ?.exitCode !== undefined,
  );
  expect(await host.handlers.terminalAttach({ id: terminal.id })).toContain(
    second,
  );
  expect(
    host.snapshot().terminals.find((entry) => entry.id === terminal.id)
      ?.exitCode,
  ).toBe(0);
  expect(terminalData.some((entry) => entry.id === terminal.id)).toBe(
    false,
  );
  expect(host.handlers.terminalReveal({ id: terminal.id })).toBe(true);
  expect(
    host.snapshot().terminals.find((entry) => entry.id === terminal.id)
      ?.hidden,
  ).toBeUndefined();
  expect(host.handlers.terminalAttach({ id: terminal.id })).toContain(second);
  host.handlers.terminalWrite({ id: terminal.id, inputText: "printf 'reused-%s\\n' shell\r" });
  await until(() => terminalData.some((entry) => entry.id === terminal.id && entry.outputText.includes("reused-shell")));
  expect(host.core.conversation.workspace.activeRootId).toBe(active);
  await expect(
    Promise.resolve().then(() =>
      host.handlers.projectCommandRun({
        rootId: "missing",
        id: "package.json:where",
      }),
    ),
  ).rejects.toThrow();
  await Bun.write(join(second, "package.json"), '{"scripts":{}}');
  await expect(
    host.handlers.projectCommandRun({
      rootId: project.rootId,
      id: "package.json:where",
    }),
  ).rejects.toThrow();
});

test("Ctrl+C interrupts a project command and releases its terminal for input", async () => {
  const { second, host, terminalData } = await setup();
  await Bun.write(join(second, "package.json"), JSON.stringify({
    scripts: { wait: "echo waiting-for-interrupt && sleep 60" },
  }));
  const rootId = host.core.conversation.workspace.folders.find((folder) => folder.path === second)!.id;
  const { id } = await host.handlers.projectCommandRun({ rootId, id: "package.json:wait" });
  host.handlers.terminalReveal({ id });
  const output = () => terminalData.filter((entry) => entry.id === id).map((entry) => entry.outputText).join("");
  if (!(await host.handlers.terminalAttach({ id })).includes("waiting-for-interrupt"))
    await until(() => output().includes("waiting-for-interrupt"));
  host.handlers.terminalWrite({ id, inputText: "\x03" });
  await until(() => host.snapshot().terminals.find((entry) => entry.id === id)?.commandExitCode !== undefined);
  host.handlers.terminalWrite({ id, inputText: "printf 'after-%s\\n' interrupt\r" });
  await until(() => output().includes("after-interrupt"));
  host.handlers.terminalWrite({ id, inputText: "exit 7\r" });
  await until(() => host.snapshot().terminals.find((entry) => entry.id === id)?.exitCode === 7);
});

test("rerunning a finished command replaces only the background copy of its output", async () => {
  const { second, host } = await setup();
  const rootId = host.core.conversation.workspace.folders.find(
    (root) => root.path === second,
  )!.id;
  const input = { rootId, id: "package.json:where" };
  const open = await host.handlers.projectCommandRun(input);
  expect(host.handlers.terminalReveal({ id: open.id })).toBe(true);
  await until(() => open.commandExitCode !== undefined);

  const old = await host.handlers.projectCommandRun(input);
  await until(() => old.exitCode !== undefined);
  const latest = await host.handlers.projectCommandRun(input);
  expect(latest.hidden).toBe(true);
  expect(host.snapshot().terminals.map((terminal) => terminal.id)).toEqual([
    open.id,
    latest.id,
  ]);
  expect(host.handlers.terminalReveal({ id: old.id })).toBe(false);
});
test("remote state does not consume the desktop delta and refuses stale sessions or configuration commands", async () => {
  const { host, request, changes } = await setup();
  host.core.notice = "Remote state test";
  host.core.notify();
  const remote = (await request("ready")) as { snapshot: { notice: string } };
  expect(remote.snapshot.notice).toBe("Remote state test");
  await until(() =>
    changes.some((change) => change.notice === "Remote state test"),
  );
  await expect(
    host.remoteCall({
      name: "submit",
      conversationId: "old",
      input: { text: "Wrong session" },
    }),
  ).rejects.toThrow();
  await expect(request("submit", { text: "/engine claude" })).rejects.toThrow();
  await expect(request("submit", { text: "" })).rejects.toThrow();
  await expect(
    request("sessionOpen", { id: "outside-workspace" }),
  ).rejects.toThrow();
  expect(host.core.messages().some((row) => row.text === "Wrong session")).toBe(
    false,
  );
});
test("remote configure validates and forwards settings, and models returns the catalogue", async () => {
  const { host, request } = await setup();
  let configured: unknown;
  let modelCalls = 0;
  const configure = host.handlers.configure;
  const models = host.handlers.models;
  host.handlers.configure = (settings) => {
    configured = settings;
  };
  host.handlers.models = () => {
    modelCalls += 1;
    return [];
  };
  try {
    await expect(request("configure", { engine: "unknown" })).rejects.toThrow();
    await expect(request("configure", { mode: "turbo" })).rejects.toThrow();
    await expect(
      request("configure", { model: "x".repeat(201) }),
    ).rejects.toThrow();
    await expect(
      request("configure", { effort: "x".repeat(65) }),
    ).rejects.toThrow();
    await expect(request("configure", { ultracode: "yes" })).rejects.toThrow();
    await request("configure", {
      engine: "claude",
      mode: "plan",
      model: "sonnet",
      effort: "high",
      ultracode: true,
    });
    expect(configured).toEqual({
      engine: "claude",
      mode: "plan",
      model: "sonnet",
      effort: "high",
      ultracode: true,
    });
    expect(await request("models")).toEqual([]);
    expect(modelCalls).toBe(1);
    host.core.conversation.goal = {
      objective: "Remote goal",
      status: "paused",
      turns: 1,
    };
    await request("goalAction", { action: "remove" });
    expect(host.core.conversation.goal).toBeUndefined();
    expect(host.core.conversation.mode).toBe("auto");
  } finally {
    host.handlers.configure = configure;
    host.handlers.models = models;
  }
});
test("remote requests run through the existing agent, preserve desktop drafts and follow session switches", async () => {
  const { host, request, native } = await setup();
  await host.handlers.saveDraft({ text: "Desktop draft", attachments: [] });
  await request("submit", { text: "A remote request" });
  await until(() =>
    native.codex.sessions.some((session) => session.prompts.length > 0),
  );
  await until(() => !host.core.main.busy);
  expect(
    host.core
      .messages()
      .some((row) => row.role === "user" && row.text === "A remote request"),
  ).toBe(true);
  expect(host.snapshot().draft.text).toBe("Desktop draft");
  const old = host.core.conversation.id;
  await request("sessionNew");
  expect(host.core.conversation.id).not.toBe(old);
  await request("sessionOpen", { id: old });
  expect(host.core.conversation.id).toBe(old);
});

test("closing a running project command terminates its child process group", async () => {
  const { host, second } = await setup();
  await Bun.write(
    join(second, "parent.ts"),
    `const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {stdout:"ignore",stderr:"ignore"}); await Bun.write("child.pid", String(child.pid)); await child.exited;`,
  );
  await Bun.write(
    join(second, "package.json"),
    JSON.stringify({ scripts: { dev: "bun parent.ts" } }),
  );
  const root = host.core.conversation.workspace.folders.find(
    (root) => root.path === second,
  )!;
  const [first, duplicate] = await Promise.all([
    host.handlers.projectCommandRun({
      rootId: root.id,
      id: "package.json:dev",
    }),
    host.handlers.projectCommandRun({
      rootId: root.id,
      id: "package.json:dev",
    }),
  ]);
  expect(duplicate.id).toBe(first.id);
  const pidFile = Bun.file(join(second, "child.pid"));
  for (let i = 0; i < 100 && !(await pidFile.exists()); i++)
    await Bun.sleep(10);
  const pid = Number(await pidFile.text());
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  expect(alive()).toBe(true);
  await host.handlers.terminalClose({ id: first.id });
  const running = async () => {
    const child = Bun.spawn(["ps", "-o", "stat=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const state = (await new Response(child.stdout).text()).trim();
    await child.exited;
    return !!state && !state.startsWith("Z");
  };
  for (let i = 0; i < 100 && (await running()); i++) await Bun.sleep(10);
  expect(await running()).toBe(false);
});
