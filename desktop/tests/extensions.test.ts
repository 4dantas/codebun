import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { deferred } from "../../src/adapters/engines/rpc";
import { Lightpanda } from "../../src/adapters/browser/lightpanda";
import { Codegraph } from "../../src/adapters/codegraph";
import { engines, type Probe } from "../../src/domain/types";
import { agentManifests } from "../../src/adapters/engines/manifest";
import { Store } from "../../src/adapters/storage/store";
import { t } from "../../src/i18n/core";
import { fakeRtkRelease } from "../../tests/rtk-release-fixture";
import { fixture, fakeAdapters, until } from "../../tests/helpers";
import { agentInstallCommand, extensionHandlers } from "../src/host/services/extensions";
import { Host, type HostOptions } from "../src/host/host";
import { Terminals } from "../src/host/workspace/terminals";
import type { ExtensionId } from "../src/contracts/extensions";
import type { SnapshotDelta } from "../src/contracts/protocol";
import type { ThemeId } from "../src/contracts/themes";

async function setup(
  emit: HostOptions["emit"] = () => {},
  registryUrl?: string,
  rtkOptions?: HostOptions["rtk"],
) {
  const harness = await fixture();
  const native = fakeAdapters();
  const options: HostOptions = {
    version: "test",
    invocation: { command: "true", args: [] },
    emit,
    pickFolder: async () => undefined,
    pickFiles: async () => [],
    window() {},
    openExternal() {},
    newWindow() {},
    statePath: join(harness.directory, "state/db"),
    workspace: harness.repo,
    native,
    rtk: { executable: null, home: join(harness.directory, "home"), ...rtkOptions },
    browser: { executable: null, dir: join(harness.directory, "browser") },
    codegraph: {
      executable: null,
      dir: join(harness.directory, "codegraph"),
      home: join(harness.directory, "home"),
    },
    registryAgents: {
      directory: join(harness.directory, "registry-agents"),
      registryUrl: registryUrl ?? "http://127.0.0.1:9/registry.json",
    },
    plugins: [
      { manifest: { id: "example", name: { en: "Example", pt: "Exemplo" } } },
      {
        manifest: {
          id: "internal",
          name: { en: "Internal", pt: "Interno" },
          isHiddenFromCatalog: true,
        },
      },
    ],
    installCommand: () => {
      throw new Error("Installer command must be injected by this test");
    },
    loginCommand: () => {
      throw new Error("Tests cannot run an agent CLI");
    },
  };
  let host = new Host(options);
  await host.start();
  return {
    ...harness,
    get host() {
      return host;
    },
    native,
    restart: async () => {
      await host.shutdown();
      host = new Host(options);
      await host.start();
    },
    done: async () => {
      await host.shutdown();
      await harness.cleanup();
    },
  };
}

test("extension snapshots carry the account tag and probe identity together", async () => {
  const testHost = await setup();
  const accountStatus = {
    engine: "claude",
    available: true,
    authenticated: true,
    auth: "Claude Code · Team",
    identity: "work@example.com",
    plan: "Team",
    version: "fake",
  } satisfies Probe;
  const probe = spyOn(testHost.native.claude, "probe").mockResolvedValue(accountStatus);
  try {
    await testHost.host.handlers.saveAgentAccount({ engine: "claude", tag: "Trabalho" });
    const account = () => testHost.host.snapshot().plugins.find((plugin) => plugin.id === "claude");
    await until(() => account()?.probe?.identity === "work@example.com");
    expect(JSON.parse(JSON.stringify(account()))).toMatchObject({
      provider: "claude",
      accountTag: "Trabalho",
      probe: { authenticated: true, identity: "work@example.com", plan: "Team" },
    });
  } finally {
    probe.mockRestore();
    await testHost.done();
  }
});

test("extension agents reuse connect/disconnect and refuse disconnect while working", async () => {
  const testHost = await setup();
  try {
    for (const engine of engines) {
      expect(
        await testHost.host.handlers.extensionInstall({
          id: `agent:${engine}`,
        }),
      ).toEqual({});
      expect(testHost.host.plugins.connected(engine)).toBe(true);
      await until(() => !testHost.host.core.switching);
      await testHost.host.handlers.extensionEnable({
        id: `agent:${engine}`,
        enabled: false,
      });
      expect(testHost.host.plugins.connected(engine)).toBe(false);
    }
    await testHost.host.handlers.extensionEnable({
      id: "agent:codex",
      enabled: true,
    });
    await until(() => !testHost.host.core.switching);
    await testHost.host.core.switch("codex");
    testHost.native.codex.hold = true;
    const turn = testHost.host.core.send("held test turn");
    await until(() => testHost.native.codex.active > 0);
    await expect(
      testHost.host.handlers.extensionEnable({
        id: "agent:codex",
        enabled: false,
      }),
    ).rejects.toThrow();
    expect(testHost.host.plugins.connected("codex")).toBe(true);
    await testHost.host.core.stopMain();
    await turn;
    await testHost.host.handlers.extensionEnable({
      id: "agent:codex",
      enabled: false,
    });
    expect(testHost.host.plugins.connected("codex")).toBe(false);
    await testHost.host.handlers.pluginConnect({ id: "claude" });
    expect(testHost.host.plugins.connected("claude")).toBe(true);
    await until(() => !testHost.host.core.switching);
    await testHost.host.handlers.pluginDisconnect({ id: "claude" });
    expect(testHost.host.plugins.connected("claude")).toBe(false);
  } finally {
    await testHost.done();
  }
});

test("missing agents run the literal official installer in a visible terminal and refresh on exit", async () => {
  const testHost = await setup();
  const exited = deferred<number>();
  const opened: Parameters<Terminals["open"]>[0][] = [];
  const terminals: ReturnType<Terminals["list"]> = [
    {
      id: "rtk-setup",
      title: "RTK",
      kind: "setup",
      engine: "codex",
      cwd: testHost.repo,
    },
  ];
  const list = spyOn(Terminals.prototype, "list").mockImplementation(
    () => terminals,
  );
  const terminal = spyOn(Terminals.prototype, "open").mockImplementation(
    (options) => {
      opened.push(options);
      const summary = {
        id: `installer-${opened.length}`,
        title: options.title,
        kind: options.kind,
        cwd: options.cwd,
        engine: options.engine,
      };
      terminals.push(summary);
      return { terminal: summary, exited: exited.promise };
    },
  );
  const commands: string[] = [];
  (testHost.host as any).options.installCommand = (
    _engine: string,
    command: string,
  ) => {
    commands.push(command);
    return ["/injected/installer-command", command];
  };
  const probes = spyOn(testHost.native.codex, "probe").mockImplementation(
    async () => ({
      engine: "codex",
      available: false,
      auth: "",
      version: "fake",
    }),
  );
  try {
    const installation = await testHost.host.handlers.extensionInstall({
      id: "agent:codex",
    });
    expect(installation).toMatchObject({ terminal: { id: "installer-1" } });
    const concurrent = await Promise.all([
      testHost.host.handlers.extensionInstall({ id: "agent:codex" }),
      testHost.host.handlers.extensionInstall({ id: "agent:codex" }),
    ]);
    expect(concurrent).toEqual([installation, installation]);
    expect(commands).toEqual([agentManifests.codex.install!]);
    expect(opened).toEqual([
      expect.objectContaining({
        command: ["/injected/installer-command", agentManifests.codex.install],
        kind: "setup",
        engine: "codex",
        cwd: homedir(),
      }),
    ]);
    terminals[1]!.exitCode = 1;
    expect(
      await testHost.host.handlers.extensionInstall({ id: "agent:codex" }),
    ).toMatchObject({ terminal: { id: "installer-2" } });
    terminals.splice(2, 1);
    expect(
      await testHost.host.handlers.extensionInstall({ id: "agent:codex" }),
    ).toMatchObject({ terminal: { id: "installer-3" } });
    expect(commands).toHaveLength(3);
    expect(testHost.host.plugins.connected("codex")).toBe(false);
    const before = probes.mock.calls.length;
    probes.mockImplementation(async () => ({
      engine: "codex",
      available: true,
      auth: "test",
      version: "fake",
    }));
    exited.resolve(0);
    await until(
      () =>
        probes.mock.calls.length > before &&
        testHost.host
          .snapshot()
          .plugins.some((p) => p.id === "codex" && p.probe?.available),
    );
  } finally {
    exited.resolve(1);
    terminal.mockRestore();
    list.mockRestore();
    await testHost.done();
  }
});

test("all vendor commands are passed as shell text without executing them; fallback returns homepage", async () => {
  const commands: string[] = [];
  const handlers = extensionHandlers({
    commands: () =>
      ({}) as ReturnType<Parameters<typeof extensionHandlers>[0]["commands"]>,
    probe: async (engine) => ({ engine, available: false, auth: "" }),
    installAgent: async (_engine, command) => {
      commands.push(command);
      return { id: "fake" };
    },
    features: () => [],
    purgePreferences() {},
    themes: () => [],
    installTheme() {},
    deactivateTheme() {},
    uninstallTheme() {},
    isSolarActive: () => false,
    setSolarState() {},
    managedTools: () => ({}),
  });
  for (const engine of engines) {
    expect(await handlers.extensionInstall({ id: `agent:${engine}` })).toEqual({
      terminal: { id: "fake" },
    });
    const command = agentManifests[engine].install!;
    expect(agentInstallCommand(command)).toEqual([
      process.env.SHELL || "/bin/sh",
      "-lc",
      command,
    ]);
  }
  expect(commands).toEqual(engines.map((engine) => agentManifests[engine].install!));
  const install = agentManifests.antigravity.install;
  try {
    delete agentManifests.antigravity.install;
    expect(
      await handlers.extensionInstall({ id: "agent:antigravity" }),
    ).toEqual({ homepage: agentManifests.antigravity.homepage });
  } finally {
    agentManifests.antigravity.install = install;
  }
});

test("tools dispatch install, cancel, enable and uninstall", async () => {
  const release = fakeRtkRelease();
  const testHost = await setup(undefined, undefined, { fetch: release.fetcher, platform: "linux", arch: "x64" });
  const preparers = testHost.host.core.infrastructure.sessionTools;
  const browser = preparers.find((tool) => tool instanceof Lightpanda)!;
  const graph = preparers.find((tool) => tool instanceof Codegraph)!;
  const browserInstall = spyOn(
    browser,
    "install",
  ).mockImplementation(async () => ({ state: "absent", enabled: false }));
  const browserCancel = spyOn(
    browser,
    "cancelInstall",
  ).mockImplementation(() => {});
  const graphInstall = spyOn(
    graph,
    "install",
  ).mockImplementation(async () => ({ state: "absent", enabled: false }));
  const graphCancel = spyOn(
    graph,
    "cancelInstall",
  ).mockImplementation(() => {});
  try {
    for (const tool of ["lightpanda", "codegraph"] as const) {
      const id = `tool:${tool}` as const;
      expect(await testHost.host.handlers.extensionInstall({ id })).toEqual({});
      await testHost.host.handlers.extensionCancelInstall({ id });
      await testHost.host.handlers.extensionEnable({ id, enabled: true });
      expect(
        (
          await testHost.host.handlers[
            tool === "lightpanda" ? "browserStatus" : "codegraphStatus"
          ](undefined)
        ).enabled,
      ).toBe(true);
      await testHost.host.handlers.extensionUninstall({ id });
      expect(
        (
          await testHost.host.handlers[
            tool === "lightpanda" ? "browserStatus" : "codegraphStatus"
          ](undefined)
        ).enabled,
      ).toBe(false);
    }
    expect(browserInstall).toHaveBeenCalledTimes(1);
    expect(browserCancel).toHaveBeenCalledTimes(1);
    expect(graphInstall).toHaveBeenCalledTimes(1);
    expect(graphCancel).toHaveBeenCalledTimes(1);
    const rtkId = "tool:rtk";
    expect(await testHost.host.handlers.extensionInstall({ id: rtkId })).toEqual({});
    expect(await testHost.host.handlers.rtkStatus(undefined)).toMatchObject({
      state: "ready", source: "managed", enabled: true,
    });
    expect(await Bun.file(join(testHost.directory, "state/rtk/rtk")).exists()).toBe(true);
    await expect(testHost.host.handlers.rtkConfigure({ engine: "claude" }))
      .rejects.toThrow(t("rtk.configureRequiresPath"));
    await testHost.host.handlers.extensionCancelInstall({ id: rtkId });
    await testHost.host.handlers.extensionUninstall({ id: rtkId });
    expect(await testHost.host.handlers.rtkStatus(undefined)).toMatchObject({
      state: "absent", enabled: false,
    });
    expect(release.requests).toEqual([release.releaseUrl, release.downloadUrl]);
    await testHost.host.handlers.extensionEnable({
      id: "tool:rtk",
      enabled: false,
    });
    expect(testHost.host.core.store.preference("rtk")).toBe("0");
    await testHost.host.handlers.extensionEnable({
      id: "tool:rtk",
      enabled: true,
    });
    expect(testHost.host.core.store.preference("rtk")).toBe("1");
  } finally {
    for (const spy of [
      browserInstall,
      browserCancel,
      graphInstall,
      graphCancel,
    ])
      spy.mockRestore();
    await testHost.done();
  }
});

test("features install and enable identically; uninstall keeps preferences unless purge is requested", async () => {
  const testHost = await setup();
  try {
    const store = testHost.host.core.store;
    store.setPreference("feature:example:setting", "keep");
    store.setPreference("feature:example:other", "keep");
    store.setPreference("feature:example-other:setting", "untouched");
    await testHost.host.handlers.extensionUninstall({ id: "feature:example" });
    expect(testHost.host.snapshot().features.example).toBe(false);
    expect(testHost.host.snapshot().features.internal).toBe(true);
    expect(testHost.host.snapshot().featureManifests).toEqual([
      { id: "example", name: { en: "Example", pt: "Exemplo" } },
    ]);
    expect(store.preference("feature:example:setting")).toBe("keep");
    await testHost.host.handlers.extensionInstall({ id: "feature:example" });
    expect(testHost.host.snapshot().features.example).toBe(true);
    await testHost.host.handlers.extensionEnable({
      id: "feature:example",
      enabled: false,
    });
    expect(testHost.host.snapshot().features.example).toBe(false);
    await testHost.host.handlers.extensionEnable({
      id: "feature:example",
      enabled: true,
    });
    expect(testHost.host.snapshot().features.example).toBe(true);
    await testHost.host.handlers.extensionUninstall({
      id: "feature:example",
      purge: true,
    });
    expect(store.preference("feature:example")).toBe("0");
    expect(store.preference("feature:example:setting")).toBeUndefined();
    expect(store.preference("feature:example:other")).toBeUndefined();
    expect(store.preference("feature:example-other:setting")).toBe("untouched");
    testHost.host.handlers.featureEnable({ id: "example", enabled: true });
    expect(testHost.host.snapshot().features.example).toBe(true);
  } finally {
    await testHost.done();
  }
});

test("prefix preference deletion treats wildcards literally", async () => {
  const harness = await fixture();
  const store = new Store(join(harness.directory, "state/db"));
  try {
    store.setPreference("feature:a_%:key", "remove");
    store.setPreference("feature:abc:key", "keep");
    store.deletePreferences("feature:a_%:");
    expect(store.preference("feature:a_%:key")).toBeUndefined();
    expect(store.preference("feature:abc:key")).toBe("keep");
  } finally {
    store.close();
    await harness.cleanup();
  }
});

test("themes install and activate immediately; disabling keeps the installation and uninstalling resets it", async () => {
  const testHost = await setup();
  try {
    const store = testHost.host.core.store;
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: [],
    });
    expect(
      await testHost.host.handlers.extensionInstall({ id: "theme:dracula" }),
    ).toEqual({});
    expect(testHost.host.snapshot().themes).toEqual({
      active: "dracula",
      global: "dracula",
      installed: ["dracula"],
    });
    expect(store.preference("theme:installed:dracula")).toBe("1");
    expect(store.preference("theme:active")).toBe("dracula");
    await testHost.host.handlers.extensionInstall({ id: "theme:dracula" });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "dracula",
      global: "dracula",
      installed: ["dracula"],
    });

    await testHost.host.handlers.extensionEnable({
      id: "theme:dracula",
      enabled: false,
    });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: ["dracula"],
    });
    expect(store.preference("theme:installed:dracula")).toBe("1");
    expect(store.preference("theme:active")).toBe("codebun");
    await testHost.host.handlers.extensionEnable({
      id: "theme:dracula",
      enabled: true,
    });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "dracula",
      global: "dracula",
      installed: ["dracula"],
    });

    await testHost.host.handlers.extensionUninstall({ id: "theme:dracula" });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: [],
    });
    expect(store.preference("theme:installed:dracula")).toBe("0");
    expect(store.preference("theme:active")).toBe("codebun");
    await testHost.host.handlers.extensionUninstall({
      id: "theme:dracula",
      purge: true,
    });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: [],
    });
  } finally {
    await testHost.done();
  }
});

test("enabling a missing theme installs it; disabling or uninstalling an inactive theme preserves the selection", async () => {
  const testHost = await setup();
  const setTheme = spyOn(testHost.host.handlers, "setTheme");
  try {
    await testHost.host.handlers.extensionEnable({
      id: "theme:dracula",
      enabled: false,
    });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: [],
    });
    expect(setTheme).not.toHaveBeenCalled();
    await testHost.host.handlers.extensionEnable({
      id: "theme:dracula",
      enabled: true,
    });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "dracula",
      global: "dracula",
      installed: ["dracula"],
    });
    testHost.host.handlers.setTheme({ id: "codebun" });
    setTheme.mockClear();

    await testHost.host.handlers.extensionEnable({
      id: "theme:dracula",
      enabled: false,
    });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: ["dracula"],
    });
    await testHost.host.handlers.extensionUninstall({ id: "theme:dracula" });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: [],
    });
    expect(setTheme).not.toHaveBeenCalled();
  } finally {
    setTheme.mockRestore();
    await testHost.done();
  }
});

test("extension theme actions follow the active space scope", async () => {
  const testHost = await setup();
  try {
    const { handlers } = testHost.host;
    handlers.setTheme({ id: "one-dark", scope: "global" });
    handlers.setTheme({ id: "tokyo-night", scope: "space" });
    await handlers.extensionInstall({ id: "theme:dracula" });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "dracula",
      global: "one-dark",
      space: "dracula",
      installed: ["dracula"],
    });
    await handlers.extensionEnable({ id: "theme:dracula", enabled: false });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "one-dark",
      global: "one-dark",
      installed: ["dracula"],
    });

    handlers.setTheme({ id: "dracula", scope: "global" });
    handlers.setTheme({ id: "dracula", scope: "space" });
    await handlers.extensionEnable({ id: "theme:dracula", enabled: false });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "dracula",
      space: "codebun",
      installed: ["dracula"],
    });
    await handlers.extensionEnable({ id: "theme:dracula", enabled: true });
    expect(testHost.host.snapshot().themes?.active).toBe("dracula");
    await handlers.extensionUninstall({ id: "theme:dracula" });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: [],
    });
  } finally {
    await testHost.done();
  }
});

test("theme installation and setTheme persist across host restarts", async () => {
  const testHost = await setup();
  try {
    await testHost.host.handlers.extensionInstall({ id: "theme:dracula" });
    await testHost.restart();
    expect(testHost.host.snapshot().themes).toEqual({
      active: "dracula",
      global: "dracula",
      installed: ["dracula"],
    });
    testHost.host.handlers.setTheme({ id: "codebun" });
    await testHost.restart();
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: ["dracula"],
    });
    testHost.host.handlers.setTheme({ id: "dracula" });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "dracula",
      global: "dracula",
      installed: ["dracula"],
    });
    await testHost.restart();
    expect(testHost.host.snapshot().themes).toEqual({
      active: "dracula",
      global: "dracula",
      installed: ["dracula"],
    });
    await testHost.host.handlers.extensionUninstall({ id: "theme:dracula" });
    await testHost.restart();
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: [],
    });
  } finally {
    await testHost.done();
  }
});

test("Solar installs, activates, deactivates and uninstalls through snapshots and host restarts", async () => {
  const snapshots: SnapshotDelta[] = [];
  const testHost = await setup((name, payload) => {
    if (name === "snapshot") snapshots.push(payload as SnapshotDelta);
  });
  const id = "icons:solar";
  try {
    const { snapshot } = await testHost.host.handlers.ready(undefined);
    expect(snapshot.iconPacks).toEqual({ active: "lucide", installed: [] });
    await testHost.host.handlers.extensionEnable({ id, enabled: false });
    expect(testHost.host.snapshot().iconPacks).toEqual(snapshot.iconPacks);

    expect(await testHost.host.handlers.extensionInstall({ id })).toEqual({});
    await until(() =>
      snapshots.some(({ iconPacks }) => iconPacks?.active === "solar"),
    );
    await testHost.restart();
    expect(testHost.host.snapshot().iconPacks).toEqual({
      active: "solar",
      installed: ["solar"],
    });

    await testHost.host.handlers.extensionEnable({ id, enabled: false });
    await testHost.restart();
    expect(testHost.host.snapshot().iconPacks).toEqual({
      active: "lucide",
      installed: ["solar"],
    });

    await testHost.host.handlers.extensionEnable({ id, enabled: true });
    expect(testHost.host.snapshot().iconPacks?.active).toBe("solar");
    await testHost.host.handlers.extensionUninstall({ id });
    await testHost.restart();
    expect(testHost.host.snapshot().iconPacks).toEqual({
      active: "lucide",
      installed: [],
    });
    await expect(
      testHost.host.handlers.extensionInstall({ id: "icons:unknown" }),
    ).rejects.toThrow();
  } finally {
    await testHost.done();
  }
});

test("setTheme rejects unknown or uninstalled themes and broadcasts valid changes", async () => {
  const snapshots: SnapshotDelta[] = [];
  const testHost = await setup((name, payload) => {
    if (name === "snapshot") snapshots.push(payload as SnapshotDelta);
  });
  try {
    const invalidIds: unknown[] = ["nope", "theme:dracula", "", null, 1];
    for (const id of invalidIds)
      expect(() =>
        testHost.host.handlers.setTheme({ id: id as ThemeId }),
      ).toThrow(t("extensions.unknown", { id: `theme:${id}` }));
    expect(() => testHost.host.handlers.setTheme({ id: "dracula" })).toThrow(
      t("auth.notInstalled", { name: "Dracula" }),
    );
    expect(testHost.host.core.store.preference("theme:active")).toBeUndefined();
    testHost.host.handlers.setTheme({ id: "codebun" });
    expect(testHost.host.core.store.preference("theme:active")).toBe("codebun");

    const ready = await testHost.host.handlers.ready(undefined);
    expect(ready.snapshot.themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: [],
    });
    await testHost.host.handlers.extensionInstall({ id: "theme:dracula" });
    await until(() =>
      snapshots.some((snapshot) => snapshot.themes?.active === "dracula"),
    );
    expect(
      snapshots.find((snapshot) => snapshot.themes?.active === "dracula")
        ?.themes,
    ).toEqual({ active: "dracula", global: "dracula", installed: ["dracula"] });
    snapshots.length = 0;
    testHost.host.handlers.setTheme({ id: "codebun" });
    await until(() =>
      snapshots.some((snapshot) => snapshot.themes?.active === "codebun"),
    );
    expect(
      snapshots.find((snapshot) => snapshot.themes?.active === "codebun")
        ?.themes,
    ).toEqual({ active: "codebun", global: "codebun", installed: ["dracula"] });
    await testHost.host.handlers.extensionUninstall({ id: "theme:dracula" });
    expect(() => testHost.host.handlers.setTheme({ id: "dracula" })).toThrow();
  } finally {
    await testHost.done();
  }
});

test("theme snapshots ignore unknown installations and fall back from invalid or uninstalled selections", async () => {
  const testHost = await setup();
  try {
    const store = testHost.host.core.store;
    store.setPreference("theme:installed:nope", "1");
    store.setPreference("theme:installed:codebun", "1");
    for (const active of ["nope", "dracula"]) {
      store.setPreference("theme:active", active);
      expect(testHost.host.snapshot().themes).toEqual({
        active: "codebun",
        global: "codebun",
        installed: [],
      });
    }
    store.setPreference("theme:installed:dracula", "0");
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: [],
    });
    store.setPreference("theme:installed:dracula", "1");
    expect(testHost.host.snapshot().themes).toEqual({
      active: "dracula",
      global: "dracula",
      installed: ["dracula"],
    });
    store.setPreference("theme:active", "nope");
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: ["dracula"],
    });
    await testHost.restart();
    expect(testHost.host.snapshot().themes).toEqual({
      active: "codebun",
      global: "codebun",
      installed: ["dracula"],
    });
  } finally {
    await testHost.done();
  }
});

test("setTheme supports per-space overrides shared by the space's projects that inherit global when cleared", async () => {
  const testHost = await setup();
  try {
    const { handlers } = testHost.host;
    const otherWorkspace = join(testHost.directory, "other-workspace");
    mkdirSync(otherWorkspace, { recursive: true });

    handlers.setTheme({ id: "one-dark", scope: "global" });
    handlers.setTheme({ id: "tokyo-night", scope: "space" });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "tokyo-night",
      global: "one-dark",
      space: "tokyo-night",
      installed: [],
    });

    await handlers.workspaceOpen({ path: otherWorkspace });
    expect(testHost.host.snapshot().themes?.space).toBe("tokyo-night");

    const personal = await handlers.spaceSave({ name: "Pessoal", icon: "Star", color: "green" });
    await handlers.projectMoveToSpace({ path: otherWorkspace, spaceId: personal });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "one-dark",
      global: "one-dark",
      installed: [],
    });

    handlers.setTheme({ id: "solarized-light", scope: "space" });
    expect(testHost.host.snapshot().themes?.active).toBe("solarized-light");

    await handlers.workspaceOpen({ path: testHost.repo });
    expect(testHost.host.snapshot().themes?.active).toBe("tokyo-night");
    await testHost.restart();
    expect(testHost.host.snapshot().themes).toEqual({
      active: "tokyo-night",
      global: "one-dark",
      space: "tokyo-night",
      installed: [],
    });

    testHost.host.handlers.setTheme({ id: null, scope: "space" });
    expect(testHost.host.snapshot().themes).toEqual({
      active: "one-dark",
      global: "one-dark",
      installed: [],
    });
  } finally {
    await testHost.done();
  }
});

test("a project theme saved before spaces stays active until its space gets a theme", async () => {
  const testHost = await setup();
  try {
    const { handlers, core } = testHost.host;
    core.store.setPreference(`theme:workspace:${core.conversation.workspace.id}`, "tokyo-night");
    expect(testHost.host.snapshot().themes?.space).toBe("tokyo-night");
    handlers.setTheme({ id: null, scope: "space" });
    expect(testHost.host.snapshot().themes?.space).toBeUndefined();
  } finally {
    await testHost.done();
  }
});

test("unknown ids and unsupported verbs fail clearly", async () => {
  const testHost = await setup();
  try {
    for (const id of [
      "agent:nope",
      "tool:nope",
      "feature:nope",
      "theme:nope",
      "theme:codebun",
      "theme:dracula:extra",
      "codex",
      "agent:codex:extra",
    ] as ExtensionId[]) {
      await expect(
        testHost.host.handlers.extensionInstall({ id }),
      ).rejects.toThrow(t("extensions.unknown", { id }));
      await expect(
        testHost.host.handlers.extensionCancelInstall({ id }),
      ).rejects.toThrow(t("extensions.unknown", { id }));
      await expect(
        testHost.host.handlers.extensionUninstall({ id, purge: true }),
      ).rejects.toThrow(t("extensions.unknown", { id }));
      await expect(
        testHost.host.handlers.extensionEnable({ id, enabled: true }),
      ).rejects.toThrow(t("extensions.unknown", { id }));
    }
    for (const id of ["agent:codex", "agent:acp:qwen-code", "agent:acp:kimi-code"] as const)
      await expect(testHost.host.handlers.extensionUninstall({ id }))
        .rejects.toThrow(t("extensions.unsupported", { id, verb: t("extensions.verb.uninstall") }));
    for (const id of [
      "agent:codex",
      "feature:example",
      "theme:dracula",
    ] as const)
      await expect(
        testHost.host.handlers.extensionCancelInstall({ id }),
      ).rejects.toThrow(
        t("extensions.unsupported", {
          id,
          verb: t("extensions.verb.cancelInstall"),
        }),
      );
  } finally {
    await testHost.done();
  }
});

test("the ACP registry commands install an agent, and uninstalling its extension removes it", async () => {
  const registry = {
    agents: [
      {
        id: "runner-agent",
        name: "Runner Agent",
        version: "2.0.0",
        description: "Started through npx",
        authors: ["CodeBun tests"],
        distribution: { npx: { package: "runner-agent@2.0.0", args: ["acp"] } },
      },
    ],
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(registry) });
  const testHost = await setup(() => {}, `http://127.0.0.1:${server.port}/registry.json`);
  try {
    const handlers = testHost.host.handlers;
    await handlers.pluginConnect({ id: "codex" });
    for (const name of ["agentRegistryList", "agentRegistryInstall", "agentRegistryCancel", "agentRegistryRemove"] as const)
      expect(typeof handlers[name]).toBe("function");
    const listed = await handlers.agentRegistryList({ query: "runner" });
    expect(listed.agents.map((agent) => agent.engine)).toEqual(["acp:runner-agent"]);
    const installed = await handlers.agentRegistryInstall({ id: "runner-agent" });
    expect(installed).toMatchObject({ installedVersion: "2.0.0", distribution: "npx" });
    expect(testHost.host.plugins.ids()).toContain("acp:runner-agent");
    expect(testHost.host.plugins.connected("acp:runner-agent")).toBe(true);

    await handlers.extensionUninstall({ id: "agent:acp:runner-agent" as ExtensionId });
    expect(testHost.host.plugins.ids()).not.toContain("acp:runner-agent");
    expect(testHost.host.plugins.connected("acp:runner-agent")).toBe(false);
    expect((await handlers.agentRegistryList({ query: "runner" })).agents[0]?.installedVersion).toBeUndefined();
    expect(existsSync(join(testHost.directory, "registry-agents", "runner-agent"))).toBe(false);
  } finally {
    server.stop(true);
    await testHost.done();
  }
});
