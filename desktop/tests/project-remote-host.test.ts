import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runControlOperation } from "../../src/adapters/mcp/control-operations";
import { Containers } from "../src/host/workspace/containers";
import { createProjectPanel } from "../src/host/commands/project-panel";
import { Terminals } from "../src/host/workspace/terminals";
import { existsSync } from "node:fs";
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
    invocation: { command: process.execPath, args: [join(import.meta.dir, "../../src/cli.ts")] },
    workspace,
    native,
    statePath: join(harness.directory, "state/db"),
    rtk: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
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
test("remote configure validates and forwards settings and a goal can be removed", async () => {
  const { host, request } = await setup();
  let configured: unknown;
  const configure = host.handlers.configure;
  host.handlers.configure = (settings) => {
    configured = settings;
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

async function connectProjectClient(host: Host) {
  const client = new Client({ name: "project-panel-test", version: "1" });
  const bridge = host.core.bridgeFor!(host.core.main);
  await client.connect(new StdioClientTransport({ ...bridge, stderr: "pipe" }));
  cleanup.push(() => client.close());
  return async (name: string, parameters = {}) => {
    const response = await client.callTool({
      name: "tool_call",
      arguments: { name, arguments: parameters },
    });
    const content = response.content as { text: string }[];
    if (response.isError) throw new Error(content[0]!.text);
    return JSON.parse(content[0]!.text);
  };
}

test("MCP starts a managed terminal in the requested project and another session can reuse it", async () => {
  const { host, second, request, native } = await setup();
  await mkdir(join(second, ".codebun"));
  await Bun.write(join(second, ".codebun/actions.json"), JSON.stringify({
    actions: { serve: { command: ["sh", "-c", "echo ready > started && sleep 60"] } },
  }));
  await request("submit", { text: "Start the second project" });
  await until(() => native.codex.sessions.length > 0 && !host.core.main.busy);
  expect(native.codex.sessions[0]!.options.instructions).toContain("run_project_command");
  const callTool = await connectProjectClient(host);
  const projects = await callTool("list_project_commands");
  const project = projects.find((folder: { path: string }) => folder.path === second);
  const command = project.commands[0];
  expect(command).toMatchObject({ name: "serve", running: false });
  const selection = { root_id: project.root_id, command_id: command.command_id };
  const started = await callTool("run_project_command", selection);
  const marker = join(second, "started");
  await until(() => existsSync(marker));
  expect(await Bun.file(marker).text()).toBe("ready\n");
  const firstSession = host.core.conversation.id;
  await host.handlers.sessionNew(undefined);
  expect(host.core.conversation.id).not.toBe(firstSession);
  await host.handlers.sessionDelete({ id: firstSession });
  const nextCall = await connectProjectClient(host);
  const listing = await nextCall("list_project_commands");
  expect(listing.find((folder: { path: string }) => folder.path === second).commands[0])
    .toMatchObject({ running: true, terminal_id: started.terminal_id });
  expect(await nextCall("run_project_command", selection)).toEqual(started);
  expect(host.snapshot().terminals).toMatchObject([{ id: started.terminal_id, cwd: second }]);
  await host.handlers.terminalClose({ id: started.terminal_id });
  expect(host.snapshot().terminals).toHaveLength(0);
}, 15000);

test("MCP reports the exit code of a failed command without treating a returned terminal as success", async () => {
  const { host, second } = await setup();
  await Bun.write(join(second, "package.json"), JSON.stringify({
    scripts: { fail: "exit 7" },
  }));
  const folder = host.core.conversation.workspace.folders.find((folder) => folder.path === second)!;
  const callTool = await connectProjectClient(host);
  const selection = { root_id: folder.id, command_id: "package.json:fail" };
  const started = await callTool("run_project_command", selection);
  await until(() => host.snapshot().terminals.some((terminal) =>
    terminal.id === started.terminal_id && terminal.commandExitCode !== undefined,
  ));
  const projects = await callTool("list_project_commands");
  const project = projects.find((entry: { root_id: string }) => entry.root_id === folder.id);
  expect(project.commands[0]).toMatchObject({
    running: false, terminal_id: started.terminal_id, exit_code: 7,
  });
}, 15000);

test("project tools reject stale commands, arbitrary input and non-local or read-only callers", async () => {
  const { host, second } = await setup();
  const core = host.core;
  const root = core.conversation.workspace.folders.find((folder) => folder.path === second)!;
  const selection = { root_id: root.id, command_id: "package.json:where" };
  const start = (parameters = {}, actorId = core.main.id) =>
    runControlOperation(core, actorId, "run_project_command", { ...selection, ...parameters });
  await expect(start({ root_id: "other" })).rejects.toThrow();
  await expect(start({ command: ["sh"] })).rejects.toThrow();
  await expect(start({}, "delegate")).rejects.toThrow();
  core.conversation.mode = "plan";
  await expect(start()).rejects.toThrow();
  core.conversation.mode = "auto";
  core.executionMode = () => "isolated";
  await expect(start()).rejects.toThrow();
  core.executionMode = () => "standard";
  await Bun.write(join(second, "package.json"), "{}");
  await expect(start()).rejects.toThrow();
  expect(host.snapshot().terminals).toHaveLength(0);
});

test("MCP selects only a listed project container by engine, root and exact ID", async () => {
  const { host, second } = await setup();
  const root = host.core.conversation.workspace.folders.find((folder) => folder.path === second)!;
  const containerId = "a".repeat(64);
  const calls: string[][] = [];
  const simulated = new Containers(async (command) => {
    if (command[1] !== "ps") {
      calls.push(command);
      return "";
    }
    return JSON.stringify({
      ID: containerId, Names: "db", State: "exited",
      Labels: { "com.docker.compose.project.working_dir": second },
    });
  }, (engine) => engine === "docker");
  host.core.projectPanel = createProjectPanel(host.core, {
    containers: simulated,
    terminals: new Terminals(() => {}, () => {}),
    locale: "pt",
  });
  const callTool = await connectProjectClient(host);
  const { containers } = await callTool("list_project_containers");
  const selected = { engine: "docker", root_id: root.id, container_id: containerId };
  expect(containers).toMatchObject([{ ...selected, name: "db", running: false }]);
  for (const invalid of [{ root_id: "other" }, { engine: "podman" }, { container_id: "--all" }])
    await expect(callTool("start_project_container", { ...selected, ...invalid })).rejects.toThrow();
  expect(await callTool("start_project_container", selected)).toMatchObject({ started: true });
  expect(calls).toEqual([["docker", "start", containerId]]);
}, 15000);
