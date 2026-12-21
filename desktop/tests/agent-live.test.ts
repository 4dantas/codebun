import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { runControlOperation } from "../../src/adapters/mcp/control-operations";
import { remoteCommands } from "../src/contracts/remote";
import { Host } from "../src/host/host";
import { findChrome } from "../src/host/live/chrome-installations";
import { openConfiguredBrowser } from "../src/host/live/remote-browser";
import { LiveTaskBrowsers } from "../src/host/live/task-browsers";
import { BrowserPage, type BrowserConnection } from "../src/host/live/browser-page";

async function openWorkspace() {
  const harness = await fixture();
  const native = fakeAdapters();
  native.claude.hold = true;
  const host = new Host({
    version: "test",
    invocation: { command: process.execPath, args: [resolve(import.meta.dir, "../../src/cli.ts")] },
    workspace: harness.repo,
    native,
    statePath: join(harness.directory, "state/db"),
    rtk: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    emit() {},
  });
  await host.start();
  host.handlers.pluginConnect({ id: "codex" });
  host.handlers.pluginConnect({ id: "claude" });
  host.core.setReviewDeliveries(false);
  host.core.taskBrowsers?.dispose();
  host.core.taskBrowsers = new LiveTaskBrowsers(host.core, () => openConfiguredBrowser(harness.directory));
  const principal = host.core.main.id;
  const delegate = async () => {
    const task = await host.core.spawn(principal, {
      engine: "claude",
      editing: false,
      prompt: "Check layout",
    });
    await until(() => !!native.claude.sessions.find((session) => session.options.actorId === task.id)?.wait);
    return { taskId: task.id, conversationId: host.core.conversation.id };
  };
  async function shutdown() {
    for (const session of native.claude.sessions) session.wait?.resolve({ status: "cancelled", text: "" });
    await host.shutdown();
    await harness.cleanup();
  }
  return { host, native, principal, delegate, shutdown };
}

function browserFixture() {
  const commands: string[] = [];
  const lifetime = new AbortController();
  let closed = false;
  const chrome: BrowserConnection = {
    ended: lifetime.signal,
    get closed() {
      return closed;
    },
    close() {
      closed = true;
      lifetime.abort();
    },
    async command(method) {
      commands.push(method);
      return method === "Page.captureScreenshot" ? { data: "jpeg" } : {};
    },
  };
  return { chrome, commands };
}

test("the inspector observes exactly one delegate and transfers browser control exclusively", async () => {
  const { host, delegate, shutdown, native, principal } = await openWorkspace();
  try {
    const { core, handlers } = host;
    const first = await delegate();
    const second = await delegate();
    const { chrome, commands } = browserFixture();
    core.taskBrowsers?.dispose();
    core.taskBrowsers = new LiveTaskBrowsers(core, async () => new BrowserPage(chrome));
    const action = (request: unknown) => runControlOperation(core, first.taskId, "live_browser", request);
    expect((await handlers.agentLiveFrame(first)).state).toBe("waiting");
    expect(commands).toEqual([]);
    await expect(action({ type: "open", url: "file:///etc/passwd" })).rejects.toThrow();
    await expect(action({ type: "open", url: "https://name:password@example.org" })).rejects.toThrow();
    await expect(action({ type: "view", taskId: second.taskId })).rejects.toThrow();
    await expect(runControlOperation(core, principal, "live_browser", { type: "view" })).rejects.toThrow();
    await action({ type: "open", url: "http://localhost:8080" });
    expect(host.snapshot().tasks.find((task) => task.id === first.taskId)?.liveBrowser).toBe(true);
    expect((await handlers.agentLiveFrame(second)).state).toBe("waiting");
    expect((await handlers.agentLiveFrame({ ...first, conversationId: "old" })).state).toBe("closed");
    const frame = await handlers.agentLiveFrame(first);
    if (frame.state !== "live") throw new Error("Missing live frame");
    const target = { ...first, streamId: frame.streamId };
    expect(await handlers.agentLiveFrame({ ...target, after: frame.sequence })).not.toHaveProperty("jpeg");
    const click = { ...target, input: { type: "click" as const, x: 30, y: 20 } };
    await expect(handlers.agentLiveInput(click)).rejects.toThrow();
    await expect(
      handlers.agentLiveControl({ ...target, taskId: second.taskId, enabled: true }),
    ).rejects.toThrow();
    await handlers.agentLiveControl({ ...target, enabled: true });
    await expect(action({ type: "view" })).rejects.toThrow("user controls");
    await expect(action({ type: "close" })).rejects.toThrow("user controls");
    await handlers.agentLiveInput(click);
    expect(commands.slice(-2)).toEqual(["Input.dispatchMouseEvent", "Input.dispatchMouseEvent"]);
    await handlers.agentLiveControl({ ...target, enabled: false });
    await expect(handlers.agentLiveInput(click)).rejects.toThrow();
    const delayedGrant = handlers.agentLiveControl({ ...target, enabled: true });
    core.taskBrowsers?.releaseControls();
    await expect(delayedGrant).rejects.toThrow("expired");
    await handlers.agentLiveControl({ ...target, enabled: true });
    core.taskBrowsers?.releaseControls();
    await expect(handlers.agentLiveInput(click)).rejects.toThrow();
    await action({ type: "view" });
    native.claude.sessions[0]!.wait!.resolve({ status: "completed", text: "ok" });
    await core.waitTask(principal, first.taskId);
    expect(chrome.closed).toBe(true);
    expect(await handlers.agentLiveFrame(first)).toEqual({ state: "closed" });
    expect(remoteCommands.some((command) => command.startsWith("agentLive"))).toBe(false);
  } finally {
    await shutdown();
  }
});

test("a browser disconnect removes its live indicator without waiting for another task event", async () => {
  const { host, delegate, shutdown } = await openWorkspace();
  try {
    const target = await delegate();
    const { chrome } = browserFixture();
    host.core.taskBrowsers?.dispose();
    const browsers = new LiveTaskBrowsers(host.core, async () => new BrowserPage(chrome));
    host.core.taskBrowsers = browsers;
    await browsers.perform(target.taskId, { type: "open", url: "http://localhost" });
    expect(host.snapshot().tasks.find((task) => task.id === target.taskId)?.liveBrowser).toBe(true);
    chrome.close();
    expect(host.snapshot().tasks.find((task) => task.id === target.taskId)?.liveBrowser).toBeUndefined();
    expect(await browsers.frame(target)).toEqual({ state: "waiting" });
  } finally {
    await shutdown();
  }
});

test("a stopped task cannot keep a late browser or its controls alive", async () => {
  const { host, delegate, shutdown } = await openWorkspace();
  const { chrome } = browserFixture();
  try {
    const { core, handlers } = host;
    const target = await delegate();
    core.taskBrowsers?.dispose();
    const launch = Promise.withResolvers<BrowserConnection>();
    core.taskBrowsers = new LiveTaskBrowsers(core, async () => new BrowserPage(await launch.promise));
    const pending = core.taskBrowsers.perform(target.taskId, { type: "open", url: "https://localhost" });
    await Promise.resolve();
    core.taskBrowsers.dispose();
    launch.resolve(chrome);
    await expect(pending).rejects.toThrow("expired");
    expect(chrome.closed).toBe(true);
    expect(await handlers.agentLiveFrame(target)).toEqual({ state: "closed" });
  } finally {
    await shutdown();
  }
});

test.skipIf(!findChrome())(
  "MCP and the inspector share the same Chrome page through a control handoff",
  async () => {
    const { host, delegate, shutdown, native } = await openWorkspace();
    const client = new Client({ name: "agent-live", version: "1" });
    const served: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        served.push(new URL(request.url).pathname);
        return new Response(
          `<body style="margin:0"><button style="width:160px;height:80px" onclick="document.body.style.background='green';fetch('/clicked')">Press</button></body>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    try {
      const target = await delegate();
      const actor = host.core.actor(target.taskId);
      expect(native.claude.sessions[0]!.options.instructions).toContain("live_browser");
      await client.connect(new StdioClientTransport({ ...host.core.bridgeFor!(actor), stderr: "pipe" }));
      const call = async (request: Record<string, unknown>) =>
        (await client.callTool({ name: "live_browser", arguments: request })).content as {
          type: string;
          data: string;
        }[];
      const opened = await call({ type: "open", url: server.url.href });
      expect(opened[0]?.type).toBe("image");
      const initial = await host.handlers.agentLiveFrame(target);
      if (initial.state !== "live") throw new Error("Missing inspector frame");
      expect(initial.remote).toBe(false);
      const control = { ...target, streamId: initial.streamId };
      await host.handlers.agentLiveControl({ ...control, enabled: true });
      await host.handlers.agentLiveInput({ ...control, input: { type: "click", x: 50, y: 30 } });
      await until(() => served.includes("/clicked"));
      await host.handlers.agentLiveControl({ ...control, enabled: false });
      const updated = await call({ type: "view" });
      const latest = await host.handlers.agentLiveFrame(control);
      if (latest.state !== "live" || !latest.jpeg) throw new Error("Expected live browser after release");
      expect(updated[0]!.data).toEqual(latest.jpeg);
      expect(latest.jpeg).not.toEqual(initial.jpeg);
      expect(served.filter((path) => path === "/")).toHaveLength(1);
      await call({ type: "close" });
      expect((await host.handlers.agentLiveFrame(target)).state).toBe("waiting");
      await call({ type: "open", url: server.url.href });
      await expect(host.handlers.agentLiveControl({ ...control, enabled: true })).rejects.toThrow("expired");
    } finally {
      await client.close();
      server.stop(true);
      await shutdown();
    }
  },
  30000,
);
