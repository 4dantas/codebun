import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { invocation as cliInvocation } from "../../../src/cli";
import { CACHE_RETENTION_DAYS, cleanStateFiles } from "../../../src/adapters/workspace/cleanup";
import {
  defaultInterface,
  launchNative,
  notifyStartFailure,
  startNative,
} from "./native";
import type { NativeWindowPorts } from "./windows/native-window";
import type { WindowIntent } from "./windows/window";

async function createLaunchFixture() {
  const directory = await mkdtemp("/tmp/cb-native-");
  return { directory, address: () => join(directory, "app") };
}

function createNativeAppFixture() {
  const openedIntents: WindowIntent[] = [];
  const closeByWindowId = new Map<number, () => void>();
  let ports: NativeWindowPorts | undefined;
  let lastWindowId = 0;
  const exit = Promise.withResolvers<number>();
  const activationStops = { count: 0 };
  const start = (stopActivation: () => Promise<void>) =>
    startNative({
      exit: exit.resolve,
      stopActivation: async () => {
        activationStops.count++;
        await stopActivation();
      },
      create: async (intent, windowPorts, closed) => {
        ports = windowPorts;
        openedIntents.push(intent);
        const id = ++lastWindowId;
        closeByWindowId.set(id, () => closed(id));
        return {
          id,
          blocksAppUpdate: () => false,
          requestClose: () => closeByWindowId.get(id)!(),
          dispose: async () => {},
        };
      },
    });
  return {
    openedIntents,
    closeByWindowId,
    exit: exit.promise,
    activationStops,
    start,
    ports: () => ports!,
  };
}

test.skipIf(process.platform !== "linux")(
  "desktop and CLI MCP commands still start after process shortcut cleanup",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "codebun-bridge-"));
    const previousState = process.env.CODEBUN_STATE_DIR;
    process.env.CODEBUN_STATE_DIR = directory;
    const fixture = createNativeAppFixture();
    const app = fixture.start(async () => {});
    try {
      await app.open({ welcome: true });
      const commands = [fixture.ports().invocation, cliInvocation()];
      const afterRetention = new Date();
      afterRetention.setUTCDate(afterRetention.getUTCDate() + CACHE_RETENTION_DAYS + 1);
      await cleanStateFiles(directory, afterRetention.getTime());
      for (const { command, args } of commands) {
        const client = new Client({ name: "codebun-test", version: "1" });
        try {
          await client.connect(new StdioClientTransport({
            command,
            args: [...args, "mcp-bridge"],
            env: { CODEBUN_STATE_DIR: directory, CODEBUN_CONTROL_ENGINE: "codex" },
          }));
          expect((await client.listTools()).tools.map(tool => tool.name)).toContain("get_goal");
        } finally {
          await client.close();
        }
      }
    } finally {
      app.forceQuit();
      if (previousState === undefined) delete process.env.CODEBUN_STATE_DIR;
      else process.env.CODEBUN_STATE_DIR = previousState;
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "one owner per session: a second launch opens its window in the first, New window adds one, closing all exits",
  async () => {
    const { directory, address } = await createLaunchFixture();
    const fixture = createNativeAppFixture();
    const firstWorkspace = join(directory, "project");
    const newWorkspace = join(directory, "other project");
    try {
      const app = await launchNative(
        [firstWorkspace],
        {},
        fixture.start,
        address,
      );
      expect(app).not.toBe("forwarded");
      const secondLaunch = await launchNative(
        [],
        { CODEBUN_WELCOME: "1" },
        fixture.start,
        address,
      );
      expect(secondLaunch).toBe("forwarded");
      await fixture.ports().newWindow(newWorkspace);
      expect(fixture.openedIntents).toEqual([
        {
          workspace: firstWorkspace,
          welcome: false,
          launchDirectory: undefined,
        },
        { welcome: true, launchDirectory: undefined },
        { workspace: newWorkspace, welcome: false },
      ]);
      fixture.closeByWindowId.get(1)!();
      fixture.closeByWindowId.get(3)!();
      expect(fixture.activationStops.count).toBe(0);
      fixture.closeByWindowId.get(2)!();
      expect(await fixture.exit).toBe(0);
      expect(fixture.activationStops.count).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a failed first window releases activation for the next launch",
  async () => {
    const { directory, address } = await createLaunchFixture();
    const fixture = createNativeAppFixture();
    try {
      await expect(
        launchNative(
          [],
          {},
          () => ({
            open: async () => {
              throw new Error("first window failed");
            },
            requestQuit() {},
            forceQuit() {},
          }),
          address,
        ),
      ).rejects.toThrow("first window failed");
      const app = await launchNative([], {}, fixture.start, address);
      expect(app).not.toBe("forwarded");
      if (app !== "forwarded") {
        app.requestQuit();
        expect(await fixture.exit).toBe(0);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "win32")(
  "Windows starts a separate host for each launch",
  async () => {
    const first = createNativeAppFixture();
    const second = createNativeAppFixture();
    const address = () => {
      throw new Error("unexpected activation address");
    };
    const apps = await Promise.all([
      launchNative([], { CODEBUN_WELCOME: "1" }, first.start, address),
      launchNative([], {}, second.start, address),
    ]);
    expect(first.openedIntents).toEqual([
      { welcome: true, workspace: undefined, launchDirectory: undefined },
    ]);
    expect(second.openedIntents).toEqual([
      { welcome: false, workspace: undefined, launchDirectory: undefined },
    ]);
    for (const app of apps) {
      expect(app).not.toBe("forwarded");
      if (app !== "forwarded") app.requestQuit();
    }
    expect(await Promise.all([first.exit, second.exit])).toEqual([0, 0]);
  },
);

test("quitting asks every window to close", async () => {
  const fixture = createNativeAppFixture();
  const app = fixture.start(async () => {});
  await app.open({ welcome: true });
  await app.open({ welcome: true });
  app.requestQuit();
  expect(await fixture.exit).toBe(0);
});

test("the interface comes from the install folder, else this tree's build, and the env wins", () => {
  const defaultUi = defaultInterface(
    {},
    join(import.meta.dir, "no-such-install/bun"),
  );
  expect(defaultUi.command[0]).toMatch(
    /native[/\\]\.out[/\\]codebun-ui(-release)?(\.exe)?$/,
  );
  expect(defaultUi.env).toEqual({ CODEBUN_UI_ASSETS: undefined });
  expect(
    defaultInterface({
      CODEBUN_UI_BIN: "/x/ui",
      CODEBUN_UI_ASSETS: "/x/assets",
    }),
  ).toEqual({
    command: ["/x/ui"],
    env: { CODEBUN_UI_ASSETS: "/x/assets" },
  });
});

test.each(["linux", "darwin", "win32"] as const)(
  "the %s bundle resolves paths from its own Resources folder",
  async (platform) => {
    const directory = await mkdtemp(join(tmpdir(), "CodeBun bundle ação "));
    const host = join(directory, "Resources", "app", "bun");
    const binary = join(
      directory,
      "Resources",
      "app",
      "native",
      platform === "win32" ? "codebun-ui.exe" : "codebun-ui",
    );
    const assets = join(directory, "Resources", "app", "native", "assets");
    try {
      await mkdir(host, { recursive: true });
      await mkdir(assets, { recursive: true });
      await writeFile(join(host, "native.js"), "");
      expect(defaultInterface({}, host, platform)).toEqual({
        command: [binary],
        env: { CODEBUN_UI_ASSETS: assets },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("the start failure notice uses notify-send, else zenity, and says how to see the error", () => {
  const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => ({
    unref() {},
  })) as unknown as typeof Bun.spawn);
  const errorSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    notifyStartFailure(
      { LANG: "pt_BR.UTF-8" },
      (name) => `/bin/${name}`,
      "linux",
    );
    notifyStartFailure(
      {},
      (name) => (name === "zenity" ? "/bin/zenity" : null),
      "linux",
    );
    notifyStartFailure({}, () => null, "linux");
    notifyStartFailure({}, (name) => `/bin/${name}`, "darwin");
    notifyStartFailure({}, (name) => `/bin/${name}`, "win32");
    const commands = spawnSpy.mock.calls.map(
      (call) => call[0] as unknown as string[],
    );
    expect(commands.map((command) => command[0])).toEqual([
      "/bin/notify-send",
      "/bin/zenity",
    ]);
    for (const command of commands)
      expect(command.join(" ")).toMatch(/(Rode|Run) codebun/);
  } finally {
    spawnSpy.mockRestore();
    errorSpy.mockRestore();
  }
});
