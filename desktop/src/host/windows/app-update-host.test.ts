import { expect, mock, test } from "bun:test";
import type { AppUpdatePorts } from "../../../../src/adapters/updates/app-update";
import type { RootFolder } from "../../../../src/domain/types";
import type { AgentUpdate } from "../../../../src/domain/updates";
import { t } from "../../../../src/i18n/core";
import { engineCommands } from "../commands/host-agent-commands";
import { Host } from "../host";
import { startNative } from "../native";
import type { HostOptions } from "../ports/host-ports";
import { checkUpdates, refreshAgentConnections } from "./host-window";
import type { NativeWindowPorts } from "./native-window";

const UPDATE = {
  current: "0.1.0",
  latest: "0.2.0",
  url: "https://github.com/4dantas/codebun/releases/tag/v0.2.0",
};
const PROJECT_FOLDER: RootFolder = {
  id: "project",
  name: "Project",
  path: "/work/project",
  available: false,
};

function fakeWindowContext(
  available: () => Promise<typeof UPDATE | undefined>,
) {
  const emit = mock<HostOptions["emit"]>();
  const state = {
    options: { appUpdates: { available }, emit },
    agentUpdates: [],
    appUpdate: undefined as typeof UPDATE | undefined,
    schedule: () => {},
    plugins: { connected: () => false },
  };
  return { context: state as never, state, emit };
}

test("stores the app update for the snapshot and announces it once", async () => {
  const { context, state, emit } = fakeWindowContext(async () => UPDATE);
  await checkUpdates(context, true);
  await checkUpdates(context, true);
  expect(state.appUpdate).toEqual(UPDATE);
  expect(emit).toHaveBeenCalledTimes(1);
  expect(emit).toHaveBeenCalledWith("toast", {
    kind: "info",
    text: t("appUpdate.available", { version: UPDATE.latest }),
  });
});

test("clears the app update when none is available", async () => {
  const { context, state } = fakeWindowContext(async () => undefined);
  state.appUpdate = UPDATE;
  await checkUpdates(context);
  expect(state.appUpdate).toBeUndefined();
});

test("a slow update check cannot restore an already installed version", async () => {
  const earlier = Promise.withResolvers<typeof UPDATE | undefined>();
  const available = mock(async (): Promise<typeof UPDATE | undefined> => undefined);
  available.mockImplementationOnce(() => earlier.promise);
  const { context, state } = fakeWindowContext(available);
  const pending = checkUpdates(context);
  await checkUpdates(context);
  earlier.resolve(UPDATE);
  await pending;
  expect(state.appUpdate).toBeUndefined();
});

test("a late terminal exit cannot start a plugin refresh after shutdown", async () => {
  const status = mock(async () => []);
  await refreshAgentConnections({ stopping: true, plugins: { status } } as never);
  expect(status).not.toHaveBeenCalled();
});

test("an update check finishing after shutdown skips announcements and agent lookups", async () => {
  const available = Promise.withResolvers<typeof UPDATE>();
  const { state, emit } = fakeWindowContext(() => available.promise);
  const lookup = mock(async () => []);
  const closing = {
    ...state, stopping: false, options: { ...state.options, updates: { available: lookup } },
    plugins: { ...state.plugins, ids: () => [] },
  };
  const pending = checkUpdates(closing as never, true);
  closing.stopping = true;
  available.resolve(UPDATE);
  await pending;
  expect(emit).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
});

test("ignores an older agent list arriving after another agent finished", async () => {
  const earlier = Promise.withResolvers<AgentUpdate[]>();
  const started = Promise.withResolvers<void>();
  const available = mock(async (): Promise<AgentUpdate[]> => []);
  available.mockImplementationOnce(() => {
    started.resolve();
    return earlier.promise;
  });
  const context = {
    options: { updates: { available } },
    agentUpdates: [],
    schedule: () => {},
    plugins: { ids: () => ["claude"], connected: () => true },
  };
  const pending = checkUpdates(context as never);
  await started.promise;
  await checkUpdates(context as never);
  earlier.resolve([{ engine: "claude", current: "1.0.0", latest: "1.1.0" }]);
  await pending;
  expect(context.agentUpdates).toEqual([]);
});

test("the periodic check refreshes model lists and survives a public data failure", async () => {
  const refreshed: string[] = [];
  const folder = { ...PROJECT_FOLDER, available: true };
  const publicModels = mock(async () => {
    throw new Error("offline");
  });
  const offered = [{ id: "claude-opus-5-6", name: "Opus", efforts: [] }];
  const core = {
    store: { preference: () => undefined, setPreference: () => {} },
    main: { engine: "codex" },
    conversation: {
      workspace: { folders: [folder], activeRootId: folder.id },
    },
    cachedModels: () => offered,
  };
  const context = {
    options: { publicModels },
    schedule: () => {},
    core,
    plugins: {
      ids: () => ["claude", "codex"],
      connected: (engine: string) => engine === "claude",
      adapters: { claude: { listModels: async () => offered } },
    },
    catalogues: {
      refresh: async (engine: string) => {
        refreshed.push(engine);
        return false;
      },
    },
  };
  await checkUpdates(context as never);
  expect(publicModels).toHaveBeenCalledTimes(1);
  expect(refreshed).toEqual(["claude"]);
  folder.available = false;
  await checkUpdates(context as never);
  expect(refreshed).toEqual(["claude"]);
});

function fakeCommandContext({
  isWelcomeScreen = false,
  source,
  folders = [PROJECT_FOLDER],
}: {
  isWelcomeScreen?: boolean;
  source?: string;
  folders?: readonly RootFolder[];
} = {}) {
  const install = mock<NonNullable<HostOptions["appUpdates"]>["install"]>(
    async () => {},
  );
  const toast = mock<(kind: string, text: string) => void>();
  const commands = engineCommands({
    appUpdate: UPDATE,
    options: { appUpdates: { install } },
    core: { conversation: { workspace: { source, folders } } },
    isWelcomeScreen,
    toast,
  } as never);
  return { commands, install, toast };
}

test.each([
  {
    source: "/work/team.code-workspace",
    expected: "/work/team.code-workspace",
  },
  { expected: PROJECT_FOLDER.path },
  { folders: [], expected: undefined },
  { isWelcomeScreen: true, expected: undefined },
])(
  "relays the selected version and workspace source $expected",
  async ({ expected, ...workspace }) => {
    const { commands, install } = fakeCommandContext(workspace);
    await commands.appUpdate({ version: UPDATE.latest });
    expect(install).toHaveBeenCalledWith(
      UPDATE.latest,
      expect.any(Function),
      expected,
    );
  },
);

function updateCommands(options: Partial<NativeWindowPorts>) {
  const toast = mock<(kind: string, text: string) => void>();
  const commands = engineCommands({
    appUpdate: UPDATE,
    isWelcomeScreen: true,
    connectedEngines: () => ["claude", "acp:kimi-code"],
    engineBusy: () => false,
    checkUpdates: async () => {},
    toast,
    options,
  } as never);
  return { ...commands, toast };
}

type AgentInstaller = NonNullable<HostOptions["updates"]>["install"];

test.each(["single", "all"])("a second %s request starts other agents and skips duplicates", async (selection) => {
  const first = Promise.withResolvers<void>();
  const install = mock<AgentInstaller>(async () => {});
  install.mockImplementationOnce(() => first.promise);
  const commands = updateCommands({ updates: { available: async () => [], install } });
  const updating = commands.agentUpdate({ engine: "claude" });
  try {
    await commands.agentUpdate(selection === "all" ? undefined : { engine: "acp:kimi-code" });
    await expect(commands.agentUpdate({ engine: "claude" })).rejects.toThrow(t("updates.running"));
    expect(install.mock.calls.map(([engines]) => engines)).toEqual([["claude"], ["acp:kimi-code"]]);
  } finally {
    first.resolve();
    await updating;
  }
});

test("a failed update releases only its own agent for retry", async () => {
  const first = Promise.withResolvers<void>();
  const install = mock<AgentInstaller>(async () => {});
  install.mockImplementationOnce(() => first.promise);
  install.mockRejectedValueOnce(new Error("installer failed"));
  const commands = updateCommands({ updates: { available: async () => [], install } });
  const updating = commands.agentUpdate({ engine: "claude" });
  try {
    await expect(commands.agentUpdate({ engine: "acp:kimi-code" })).rejects.toThrow("installer failed");
    await commands.agentUpdate({ engine: "acp:kimi-code" });
    await expect(commands.agentUpdate({ engine: "claude" })).rejects.toThrow(t("updates.running"));
    expect(install).toHaveBeenCalledTimes(3);
  } finally {
    first.resolve();
    await updating;
  }
});

test("refuses a selection that differs from the advertised version", async () => {
  const { commands, install } = fakeCommandContext();
  await expect(commands.appUpdate({ version: "0.3.0" })).rejects.toThrow(
    t("updates.none"),
  );
  expect(install).not.toHaveBeenCalled();
});

test("reports install failures as an error toast", async () => {
  const { commands, install, toast } = fakeCommandContext();
  install.mockRejectedValueOnce(new Error("installer failed"));
  await commands.appUpdate({ version: UPDATE.latest });
  expect(toast).toHaveBeenCalledWith("error", "installer failed");
});

function createHost(ports: NativeWindowPorts, emit: HostOptions["emit"]) {
  const host = new Host({
    ...ports,
    plugins: [],
    emit,
    pickFolder: async () => undefined,
    pickFiles: async () => [],
    window: () => {},
    openExternal: () => {},
  });
  host.core = { main: { state: "idle" }, tasks: [] } as unknown as Host["core"];
  return host;
}

async function openUpdateWindows(install?: AgentInstaller) {
  const windows: Array<{
    host: Host;
    commands: ReturnType<typeof updateCommands>;
    appUpdates: NonNullable<NativeWindowPorts["appUpdates"]>;
    emit: ReturnType<typeof mock<HostOptions["emit"]>>;
  }> = [];
  const closeRequests: number[] = [];
  const exited = Promise.withResolvers<number>();
  const exit = mock(exited.resolve);
  const fetchLatestRelease = mock<AppUpdatePorts["fetchLatestRelease"]>(
    async () => {
      throw new Error("the selected version should come from the window");
    },
  );
  const runInstallCommand = mock<AppUpdatePorts["runInstallCommand"]>(
    async () => ({ code: 0, stderr: "" }),
  );
  const spawnDetached = mock<AppUpdatePorts["spawnDetached"]>();
  const app = startNative({
    exit,
    ports: install ? { updates: { available: async () => [], install } } : undefined,
    createAppUpdatePorts: (requestQuit, workspace) => ({
      platform: "linux",
      fileExists: () => true,
      homeDirectory: "/home/someone",
      executablePath: "/home/someone/.local/share/codebun/desktop/bin/bun",
      processId: 4242,
      workspace,
      fetchLatestRelease,
      downloadFile: async () => {},
      createTemporaryDirectory: async () => "/tmp/update",
      removeTemporaryDirectory: async () => {},
      writeTextFile: async () => {},
      runInstallCommand,
      spawnDetached,
      requestQuit,
    }),
    create: async (_, ports, closed) => {
      const windowId = windows.length + 1;
      const emit = mock<HostOptions["emit"]>();
      const host = createHost(ports, emit);
      windows.push({ host, commands: updateCommands(ports), appUpdates: ports.appUpdates!, emit });
      return {
        id: windowId,
        blocksAppUpdate: () => host.blocksAppUpdate(),
        requestClose: () => {
          closeRequests.push(windowId);
          if (host.closeRequest()) closed(windowId);
        },
        dispose: async () => {},
      };
    },
  });
  await app.open({ welcome: true });
  await app.open({ welcome: true });
  const [first, second] = windows;
  return {
    first: first!,
    second: second!,
    closeRequests,
    exit,
    exited: exited.promise,
    fetchLatestRelease,
    runInstallCommand,
    spawnDetached,
    app,
  };
}

test.each(["app", "agent"])("starting the %s first lets both windows update before restarting", async (firstClick) => {
  const claude = Promise.withResolvers<void>();
  const kimi = Promise.withResolvers<void>();
  const install = mock<AgentInstaller>(([engine]) => engine === "claude" ? claude.promise : kimi.promise);
  const { first, second, app, runInstallCommand, closeRequests, exited } = await openUpdateWindows(install);
  const installer = Promise.withResolvers<{ code: number; stderr: string }>();
  runInstallCommand.mockImplementationOnce(() => installer.promise);
  const updateApp = () => first.commands.appUpdate({ version: UPDATE.latest });
  const updateAgent = () => second.commands.agentUpdate({ engine: "claude" });
  const appFirst = firstClick === "app" ? updateApp() : undefined;
  const updatingClaude = updateAgent();
  const updatingApp = appFirst ?? updateApp();
  const updatingKimi = first.commands.agentUpdate({ engine: "acp:kimi-code" });
  try {
    expect(install).toHaveBeenCalledTimes(2);
    await expect(first.commands.agentUpdate({ engine: "claude" })).rejects.toThrow(t("updates.running"));
    installer.resolve({ code: 0, stderr: "" });
    await updatingApp;
    expect(runInstallCommand).toHaveBeenCalledTimes(1);
    const ready = t("appUpdate.readyToRestart", { version: UPDATE.latest });
    expect(first.commands.toast).not.toHaveBeenCalledWith("info", ready);
    await expect(second.appUpdates.install(UPDATE.latest, () => {})).rejects.toThrow(t("updates.running"));
    expect(closeRequests).toEqual([]);
    kimi.resolve();
    await updatingKimi;
    expect(closeRequests).toEqual([]);
    claude.resolve();
    await updatingClaude;
    expect(first.commands.toast).toHaveBeenCalledWith("info", ready);
    expect(closeRequests).toEqual([1, 2]);
    expect(await exited).toBe(0);
  } finally {
    installer.resolve({ code: 0, stderr: "" });
    kimi.resolve();
    claude.resolve();
    app.forceQuit();
  }
});

test.each(["unsaved files", "a busy session"] as const)(
  "refuses the update when another window has %s",
  async (blocker) => {
    const { first, second, runInstallCommand, closeRequests, app } =
      await openUpdateWindows();
    try {
      if (blocker === "unsaved files")
        second.host.handlers.setUnsavedFileCount({ count: 1 });
      else second.host.core.main.busy = Promise.resolve();
      await expect(
        first.appUpdates.install(UPDATE.latest, () => {}),
      ).rejects.toThrow(t("appUpdate.busy"));
      expect(runInstallCommand).not.toHaveBeenCalled();
      expect(closeRequests).toEqual([]);
    } finally {
      app.forceQuit();
    }
  },
);

test.each(["unsaved files", "a busy session"] as const)(
  "shares the install lock and waits for the user when another window gets %s during the install",
  async (blocker) => {
  const fixture = await openUpdateWindows();
  const {
    first,
    second,
    app,
    closeRequests,
    exit,
    exited,
    runInstallCommand,
    spawnDetached,
    fetchLatestRelease,
  } = fixture;
  const installing = Promise.withResolvers<void>();
  const installer = Promise.withResolvers<{ code: number; stderr: string }>();
  runInstallCommand.mockImplementationOnce(() => {
    installing.resolve();
    return installer.promise;
  });
  const installation = first.appUpdates.install(
    UPDATE.latest,
    () => {},
    "/work/team.code-workspace",
  );
  try {
    await installing.promise;
    await expect(
      second.appUpdates.install(UPDATE.latest, () => {}),
    ).rejects.toThrow(t("updates.running"));
    expect(runInstallCommand).toHaveBeenCalledTimes(1);
    expect(closeRequests).toEqual([]);
    if (blocker === "unsaved files")
      second.host.handlers.setUnsavedFileCount({ count: 1 });
    else second.host.core.main.busy = Promise.resolve();
    installer.resolve({ code: 0, stderr: "" });
    await installation;
    expect(closeRequests).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
    expect(spawnDetached.mock.calls[0]?.[0].at(-1)).toBe(
      "/work/team.code-workspace",
    );
    expect(fetchLatestRelease).not.toHaveBeenCalled();
    await expect(
      second.appUpdates.install(UPDATE.latest, () => {}),
    ).rejects.toThrow(t("appUpdate.readyToRestart", { version: UPDATE.latest }));
    second.host.handlers.setUnsavedFileCount({ count: 0 });
    second.host.core.main.busy = undefined;
    app.requestQuit();
    expect(await exited).toBe(0);
  } finally {
    installer.resolve({ code: 0, stderr: "" });
    await installation.catch(() => {});
    app.forceQuit();
  }
  },
);

test("releases the shared lock after a failed install", async () => {
  const { first, second, runInstallCommand, closeRequests, app } =
    await openUpdateWindows();
  try {
    runInstallCommand.mockResolvedValueOnce({
      code: 1,
      stderr: "failed to install",
    });
    await expect(
      first.appUpdates.install(UPDATE.latest, () => {}),
    ).rejects.toThrow("failed to install");
    expect(closeRequests).toEqual([]);
    await second.appUpdates.install(UPDATE.latest, () => {});
    expect(closeRequests).toEqual([1, 2]);
  } finally {
    app.forceQuit();
  }
});
