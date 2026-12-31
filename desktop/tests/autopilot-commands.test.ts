import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseAutopilotRequest } from "../../src/adapters/mcp/autopilot";
import { listedBridgeTools } from "../../src/adapters/mcp/bridge";
import { ControlServer } from "../../src/adapters/mcp/control";
import { autopilotDefaults } from "../../src/domain/autopilot/settings";
import { mentionsAutopiloto } from "../../src/domain/autopilot/mention";
import { describeMcpTool } from "../../src/domain/mcp-tool-presentation";
import { coreLocale, setCoreLocale } from "../../src/i18n/core";
import type { Autopilot } from "../../src/ports/autopilot";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { autopilotController, isCodeBunPort, screenVms } from "../src/host/composition/autopilot-vms";
import { Host } from "../src/host/host";
import { RemoteConnection } from "../src/host/services/remote";

const unsupported = async () => ({ status: "unsupported" as const });
const machineSpies: { mockRestore(): void }[] = [];

beforeAll(() => {
  machineSpies.push(
    spyOn(screenVms, "setup").mockImplementation(unsupported),
    spyOn(screenVms, "install").mockImplementation(unsupported),
    spyOn(screenVms, "uninstall").mockImplementation(unsupported),
    spyOn(screenVms, "removeLeftovers").mockResolvedValue(undefined),
    spyOn(screenVms, "forgetLogins").mockResolvedValue(undefined),
    spyOn(screenVms, "start").mockRejectedValue(new Error("Unexpected VM")),
  );
});

afterAll(() => machineSpies.forEach((spy) => spy.mockRestore()));

async function openHost() {
  const project = await fixture();
  const native = fakeAdapters();
  native.claude.hold = true;
  const host = new Host({
    version: "test",
    invocation: { command: process.execPath, args: [resolve(import.meta.dir, "../../src/cli.ts")] },
    workspace: project.repo,
    native,
    statePath: join(project.directory, "state/db"),
    rtk: { executable: null, home: join(project.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    emit() {},
  });
  await host.start();
  return { project, host, native, close: async () => { await host.shutdown(); await project.cleanup(); } };
}

const parseAutopilotAction = (request: unknown) => parseAutopilotRequest(request).action;

test("the tool exposes every GUI action and is gated by the actor's bridge capability", () => {
  const find = (role?: string, enabled = true) => {
    const { direct, deferred } = listedBridgeTools(role, "claude", { hasAutopilot: enabled });
    return [...direct, ...deferred].find((tool) => tool.name === "use_autopilot");
  };
  expect(find(undefined, false)).toBeUndefined();
  for (const role of ["call", "call-task", "btw"]) expect(find(role)).toBeUndefined();
  const tool = find()!;
  expect(tool.schema.type.safeParse("saveFile").success).toBe(true);
  for (const text of ["Linux", "localhost", "live_browser", "control_computer", "use_secret", "untrusted", "release"])
    expect(tool.description).toContain(text);
  const purpose = "Testar";
  const point = { purpose, critical: false, target: "Details", x: 20, y: 15 };
  for (const action of [
    { type: "screenshot", purpose },
    { type: "click", ...point },
    { type: "drag", ...point, toX: 40, toY: 45 },
    { type: "scroll", ...point },
    { type: "text", ...point, text: "example" },
    { type: "key", ...point, keys: "Enter" },
    { type: "open", purpose, url: "http://localhost:3000" },
    { type: "run", purpose, command: "printf example" },
    { type: "copyProject", purpose },
    { type: "saveFile", purpose, path: "/tmp/report.txt" },
    { type: "askPerson", purpose },
    { type: "wait" },
    { type: "release" },
  ] as const) expect(parseAutopilotAction(action).type).toBe(action.type);
  expect(parseAutopilotAction({ type: "run", purpose, command: "printf example" })).toMatchObject({ background: false, timeoutSeconds: 30 });
  expect(() => parseAutopilotAction({ type: "open", purpose, url: "invalid" })).toThrow();
  expect(() => parseAutopilotAction({ type: "open", purpose, url: "https://user:pass@example.test" })).toThrow();
  expect(() => parseAutopilotAction({ type: "click", ...point, next: [{ type: "click", target: "Confirm" }] })).toThrow("context");
  expect(() => parseAutopilotAction({ type: "point", ...point })).toThrow();
  expect(parseAutopilotRequest({ type: "release", screenName: " Comprador " })).toEqual({ action: { type: "release" }, screenName: "Comprador" });
  for (const screenName of ["", "a".repeat(41), "duas\nlinhas"])
    expect(() => parseAutopilotRequest({ type: "release", screenName })).toThrow();
});

test("MCP bridge sends Autopiloto JPEGs as image content and keeps step details", async () => {
  const { host, close } = await openHost();
  const client = new Client({ name: "autopilot-test", version: "1.0" });
  const invocation = { command: process.execPath, args: [resolve(import.meta.dir, "../../src/cli.ts")] };
  const control = new ControlServer(host.core, invocation);
  const fakeAutopilot: Autopilot = {
    canUse: (actorId) => actorId === host.core.main.id,
    perform: async () => ({ jpeg: "c2NyZWVu", width: 1280, height: 800, url: "http://localhost:3000/" }),
    prepareSecret: async () => { throw new Error("Unexpected secret preparation"); },
    states: () => [],
    dispose() {},
  };
  try {
    await host.core.autopilot?.dispose();
    host.core.autopilot = fakeAutopilot;
    await control.start();
    const bridge = host.core.bridgeFor!(host.core.main);
    expect(bridge.env.CODEBUN_CONTROL_AUTOPILOT).toBe("1");
    await client.connect(new StdioClientTransport({ command: bridge.command, args: bridge.args, env: bridge.env }));
    const listed = await client.listTools();
    const action = { type: "open", purpose: "Testar", url: "http://localhost:3000" };
    const response = listed.tools.some((tool) => tool.name === "use_autopilot")
      ? await client.callTool({ name: "use_autopilot", arguments: action })
      : await client.callTool({ name: "tool_call", arguments: { name: "use_autopilot", arguments: action } });
    expect(response.content).toEqual([
      { type: "image", mimeType: "image/jpeg", data: "c2NyZWVu" },
      { type: "text", text: JSON.stringify({ width: 1280, height: 800, url: "http://localhost:3000/" }) },
    ]);
  } finally {
    await client.close();
    await control.close();
    await close();
  }
});

test("extension installation, settings, snapshot fields and native commands use the host wiring", async () => {
  const { host, project, close } = await openHost();
  const install = spyOn(autopilotController, "install");
  const uninstall = spyOn(autopilotController, "uninstall");
  const forget = spyOn(autopilotController, "forgetLogins");
  const settings = () => host.handlers.plugin({ id: "autopilot", name: "settings" });
  const update = (input: unknown) => host.handlers.plugin({ id: "autopilot", name: "update", input });
  try {
    expect(host.snapshot()).toMatchObject({ features: { autopilot: false }, canUseAutopilot: false });
    expect(host.snapshot().autopilotSetup).toBeUndefined();
    await expect(settings()).rejects.toThrow();
    await host.handlers.extensionInstall({ id: "feature:autopilot" });
    await until(() => install.mock.calls.length === 1);
    expect(host.snapshot().autopilotSetup).toEqual({ status: "unsupported" });
    expect(await host.handlers.autopilotSetup(undefined)).toEqual({ status: "unsupported" });
    expect(await host.handlers.autopilotFrame({ screenId: "missing" })).toEqual({ state: "closed" });
    expect(await host.handlers.autopilotInstall({ allowsSharedKernel: true })).toEqual({ status: "unsupported" });
    expect(install).toHaveBeenLastCalledWith({ allowsSharedKernel: true });
    expect(await settings()).toEqual(autopilotDefaults);
    await expect(update({ memoryLimitMiB: 512, allowsInternet: false })).rejects.toThrow();
    expect(await settings()).toEqual(autopilotDefaults);
    const updated = { memoryLimitMiB: 3072, idleMinutes: 15, allowsInternet: false, keepsLogins: true };
    expect(await update(updated)).toEqual(updated);
    const projectId = host.core.conversation.workspace.id;
    expect(await update({ keepsLogins: false })).toMatchObject({ keepsLogins: false });
    expect(forget).toHaveBeenCalledWith(projectId);
    await update({ keepsLogins: true });
    const anotherProject = join(project.directory, "other-project");
    await Bun.write(join(anotherProject, "project.txt"), "other");
    await host.handlers.workspaceOpen({ path: anotherProject });
    expect(await settings()).toEqual({ ...updated, keepsLogins: false });
    await host.handlers.workspaceOpen({ path: project.repo });
    expect(await settings()).toEqual(updated);
    await host.handlers.featureEnable({ id: "autopilot", enabled: false });
    await until(() => uninstall.mock.calls.length === 1);
    expect(host.snapshot().autopilotSetup).toBeUndefined();
    expect(host.snapshot().canUseAutopilot).toBe(false);
  } finally {
    install.mockRestore();
    uninstall.mockRestore();
    forget.mockRestore();
    await close();
  }
});

test("Autopiloto mention reaches the agent", async () => {
  const { host, native, close } = await openHost();
  try {
    expect(mentionsAutopiloto("@ Autopiloto abra a página")).toBe(true);
    expect(mentionsAutopiloto("Teste @autopiloto.")).toBe(true);
    expect(mentionsAutopiloto("`@Autopiloto` e @Copiloto")).toBe(false);
    expect(mentionsAutopiloto("> @Autopiloto")).toBe(false);
    expect(mentionsAutopiloto("/help @Autopiloto")).toBe(false);
    host.handlers.pluginConnect({ id: "claude" });
    await until(() => host.core.main.engine === "claude" && !host.core.switching);
    host.handlers.submit({ text: "@Autopiloto abra a página" });
    await until(() => native.claude.sessions.some((session) => session.prompts.length > 0));
    const prompts = native.claude.sessions.flatMap((session) => session.prompts);
    expect(prompts.some((prompt) => prompt.includes("CODEBUN AUTOPILOTO") && prompt.includes("Autopiloto is unavailable"))).toBe(true);
  } finally {
    await close();
  }
});

test("Autopiloto commands get localized activity titles in Portuguese", () => {
  const previousLocale = coreLocale();
  try {
    setCoreLocale("pt");
    for (const [type, expected] of [["open", "Abriu"], ["click", "Clicou em"], ["run", "Executou"]]) {
      const described = describeMcpTool({ server: "codebun", tool: "use_autopilot" }, { type, target: "Detalhes", url: "http://localhost:3000", purpose: "Testar" });
      expect(described.title).toBe(expected);
    }
  } finally {
    setCoreLocale(previousLocale);
  }
});

test.skipIf(process.platform !== "linux")("only listening TCP ports owned by CodeBun are blocked", async () => {
  const project = await fixture();
  const loopback = "127.0.0.1";
  const assets = join(project.directory, "remote-assets");
  const remote = new RemoteConnection({
    assets,
    addresses: () => [{ name: "test", address: loopback }],
    call: async () => undefined,
  });
  const tcpListener = createServer();
  const external = Bun.spawn([
    process.execPath, "-e",
    "const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }); console.log(server.port);",
  ], { stdout: "pipe" });
  try {
    const reader = external.stdout.getReader();
    const message = await reader.read();
    reader.releaseLock();
    expect(message.done).toBe(false);
    const externalPort = Number(new TextDecoder().decode(message.value).trim());
    expect(externalPort).toBeGreaterThan(0);
    expect(isCodeBunPort(externalPort)).toBe(false);
    await Bun.write(join(assets, "remote.html"), "<!doctype html>");
    const remoteStatus = await remote.start(loopback);
    const remotePort = Number(new URL(remoteStatus.url!).port);
    expect(isCodeBunPort(remotePort)).toBe(true);
    const address = await new Promise<ReturnType<typeof tcpListener.address>>((resolve, reject) => {
      tcpListener.once("error", reject);
      tcpListener.listen(0, loopback, () => resolve(tcpListener.address()));
    });
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    expect(isCodeBunPort(address.port)).toBe(true);
    remote.stop();
    await until(() => !isCodeBunPort(remotePort));
    await new Promise<void>((resolve) => tcpListener.close(() => resolve()));
    expect(isCodeBunPort(address.port)).toBe(false);
  } finally {
    if (tcpListener.listening) await new Promise<void>((resolve) => tcpListener.close(() => resolve()));
    remote.stop();
    external.kill();
    await external.exited;
    await project.cleanup();
  }
});
