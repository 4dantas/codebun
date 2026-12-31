import { saveAgentAccount } from "../../src/application/agent-accounts";
import { spacesKey } from "../../src/application/project-spaces";
import { MACHINE_WORKSPACE_SOURCE } from "../../src/domain/workspace-scope";
import { createTerminals } from "../src/host/workspace/terminals";
import { test, expect, mock, setSystemTime, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  activeRoot,
  loadWorkspace,
} from "../../src/adapters/workspace/load";
import { trashByHand } from "../../src/adapters/workspace/files";
import { startFakeProvider } from "../../tests/fixtures/mcp-oauth-provider";
import { fixture, fakeAdapters, run, until } from "../../tests/helpers";
import { CatalogueRefresh } from "../../src/application/models";
import { principalTranscriptRowLimit } from "../../src/application/coordinator";
import { fakeRtk } from "../../tests/rtk-stand-in";
import { prefixCommandsInstruction as rtkInstruction } from "../../src/adapters/rtk";
import { Host, isExternalUrl } from "../src/host/host";
import { maxBackground } from "../src/host/sessions/session-supervision";
import { sessionAutoArchiveDaysKey, sweepInactiveSessions } from "../src/host/sessions/session-maintenance";
import { engines, OutcomeUnknownError, type Conversation, type Task } from "../../src/domain/types";
import {
  sendNotification,
  type SystemNotification,
} from "../src/host/windows/notifications";
import { callAgent, callTimings, type VoiceEngine } from "../src/host/voice/voice";
import { parseDrawingReply, readDrawingRequest } from "../src/features/excalidraw/speech";
import { ICON_SIZES, packageRpm, stageRpm } from "../scripts/package-rpm";
import { Store } from "../../src/adapters/storage/store";
import { deferred } from "../../src/adapters/engines/rpc";
import { setCoreLocale, t, textIn } from "../../src/i18n/core";
import type { DictationOptions, SpeechOptions } from "../../src/adapters/voice/voice";
import type { RepositoryStatus } from "../src/features/api/repository-reader";
import type { Events, Snapshot, SnapshotDelta } from "../src/contracts/protocol";
import { mergeSnapshot } from "../src/remote-page/host/snapshot-delta";

type Probe = Awaited<
  ReturnType<ReturnType<typeof fakeAdapters>["codex"]["probe"]>
>;

const wire = <T>(value: T): T =>
  value === undefined ? value : JSON.parse(JSON.stringify(value));

const realAgentExecutables = new Set([
  "codex",
  "claude",
  "agy",
  "cursor-agent",
  "opencode",
  "qwen",
  "kimi",
]);

const repositoryStatus = (host: Host, root: string) =>
  host.handlers.plugin({
    id: "git",
    name: "repositoryStatus",
    input: { root },
  }) as Promise<RepositoryStatus | null>;

const repositoryRanges = (host: Host, file: string) =>
  host.handlers.plugin({
    id: "git",
    name: "repositoryRanges",
    input: { file, base: "HEAD" },
  });

let picked: string[] = [];

function fakeVoice() {
  const voice = {
    installed: true,
    kokoro: undefined as boolean | undefined,
    selectedEngine: undefined as string | undefined,
    other: false,
    broken: undefined as string | undefined,
    opening: undefined as ReturnType<typeof deferred<void>> | undefined,
    mics: [] as {
      options: DictationOptions;
      cancelled: boolean;
      text: ReturnType<typeof deferred<string>>;
    }[],
    speeches: [] as {
      text: string;
      language?: string;
      overrides?: SpeechOptions;
      stopped: boolean;
      done: ReturnType<typeof deferred<void>>;
    }[],
    speechEngine: [] as string[],
    recognizerStops: 0,
    download: undefined as
      | {
          progress: (fraction: number) => void;
          done: ReturnType<typeof deferred<void>>;
        }
      | undefined,
    tones: [] as {
      name: string;
      loop: boolean;
      stopped?: "soft" | "now";
      done: ReturnType<typeof deferred<void>>;
    }[],
  };
  const engine: VoiceEngine = {
    voiceSupported: () => true,
    voiceInstalled: () => voice.installed,
    kokoroState: (language) => voice.kokoro !== undefined && language === "pt"
      ? { installed: voice.kokoro, downloadBytes: voice.kokoro ? 0 : 109e6, speakers: ["Dora", "", "", "", "", "Santa", "Alex", "", "", ""] }
      : undefined,
    voiceDownloadSize: () => (voice.installed ? 0 : 644e6),
    otherRecognition: () => voice.other,
    installVoice: (progress, engine) => {
      voice.selectedEngine = engine;
      voice.download = { progress: progress!, done: deferred<void>() };
      return voice.download.done.promise;
    },
    startDictation: async (options = {}) => {
      await voice.opening?.promise;
      if (voice.broken) throw new Error(voice.broken);
      const mic = { options, cancelled: false, text: deferred<string>() };
      voice.mics.push(mic);
      return {
        text: mic.text.promise,
        stop() {
          options.onRecorded?.();
          return mic.text.promise;
        },
        cancel() {
          mic.cancelled = true;
        },
      };
    },
    stopRecognition: () => void voice.recognizerStops++,
    warmSpeech: (hold = false) => void voice.speechEngine.push(`warm:${hold}`),
    stopSpeechEngine: () => void voice.speechEngine.push("stop"),
    tone: (name, loop = false) => {
      const tone = {
        name,
        loop,
        stopped: undefined as "soft" | "now" | undefined,
        done: deferred<void>(),
      };
      voice.tones.push(tone);
      if (!loop) tone.done.resolve();
      return {
        done: tone.done.promise,
        stop(now) {
          tone.stopped = now ? "now" : "soft";
          tone.done.resolve();
        },
      };
    },
    speak: (text, language, overrides) => {
      const speech = {
        text,
        language,
        overrides,
        stopped: false,
        done: deferred<void>(),
      };
      voice.speeches.push(speech);
      return {
        done: speech.done.promise,
        stop() {
          speech.stopped = true;
          speech.done.resolve();
        },
      };
    },
  };
  return Object.assign(voice, { engine });
}

async function setup(
  options: {
    seed?: (store: Store) => void;
    statePath?: string;
    login?: string;
    openExternal?: (url: string) => void;
    rtk?: boolean;
    quiet?: boolean;
    workspace?: (
      harness: Awaited<ReturnType<typeof fixture>>,
    ) => Promise<string>;
    launchDirectory?: (
      harness: Awaited<ReturnType<typeof fixture>>,
    ) => Promise<string>;
    updates?: NonNullable<ConstructorParameters<typeof Host>[0]["updates"]>;
  } = {},
) {
  picked = [];
  const harness = await fixture();
  const native = fakeAdapters();
  const events: { name: keyof Events; payload: any }[] = [];
  let held = {} as Snapshot;
  const merge = (delta: SnapshotDelta) => {
    held = mergeSnapshot(held, delta);
  };
  const statePath = options.statePath ?? join(harness.directory, "state/db");
  if (options.seed) {
    const store = new Store(statePath);
    options.seed(store);
    store.close();
  }
  const stand = join(harness.directory, "login-stand-in");
  await writeFile(stand, `#!/bin/sh\n${options.login ?? "exit 0"}\n`);
  await chmod(stand, 0o755);
  const rtk = options.rtk ? await fakeRtk(harness.directory) : null;
  const voice = fakeVoice();
  const notifications: SystemNotification[] = [];
  const host = new Host({
    voice: voice.engine,
    version: "test",
    invocation: { command: "true", args: [] },
    emit: (name, payload) => {
      events.push({ name, payload });
      if (name === "snapshot") merge(wire(payload) as SnapshotDelta);
    },
    pickFolder: async () => picked[0],
    pickFiles: async () => picked,
    window: () => {},
    openExternal: options.openExternal ?? (() => {}),
    newWindow: () => {},
    notifications: {
      publish: (notification) => void notifications.push(notification),
    },
    terminals: (onData, onChange) => {
      const terminal = createTerminals(onData, onChange);
      const open = terminal.open.bind(terminal);
      terminal.open = (request) => {
        if (
          realAgentExecutables.has(basename(request.command[0] ?? "")) ||
          (request.kind === "login" && request.command.join(" ") !== stand) ||
          (request.kind === "setup" && request.command[0] !== rtk)
        )
          throw new Error(
            `Refusing to run ${request.command.join(" ")} from a test`,
          );
        return open(request);
      };
      return terminal;
    },
    statePath,
    native,
    registryAgents: { directory: join(harness.directory, "agents") },
    updates: options.updates,
    workspace: options.launchDirectory
      ? undefined
      : options.workspace
        ? await options.workspace(harness)
        : harness.repo,
    launchDirectory: await options.launchDirectory?.(harness),
    loginCommand: () => ({ command: stand, args: [] }),
    rtk: { executable: rtk, home: join(harness.directory, "home") },
    trash: (path) => trashByHand(path, join(harness.directory, "Trash")),
  });
  const ready = host.handlers.ready;
  host.handlers.ready = async () => {
    const first = await ready(undefined);
    held = wire(first.snapshot);
    return first;
  };
  process.env.LC_ALL = "pt_BR.UTF-8";
  await host.start();
  if (!options.quiet) {
    host.handlers.pluginsRefresh(undefined);
    await until(() => !!(host as any).rtk);
  }
  const last = <K extends keyof Events>(name: K): Events[K] | undefined =>
    events.findLast((event) => event.name === name)?.payload;
  const view = () => held;
  const toasts = () =>
    events
      .filter((event) => event.name === "toast")
      .map((event) => event.payload);
  const done = async () => {
    setCoreLocale("pt");
    await host.shutdown();
    await harness.cleanup();
  };
  return {
    f: harness,
    native,
    host,
    events,
    last,
    view,
    toasts,
    notifications,
    done,
    rtk,
    voice,
    statePath,
  };
}
async function connected(context: Awaited<ReturnType<typeof setup>>) {
  const { host, view } = context;
  await host.handlers.ready(undefined);
  await host.handlers.pluginConnect({ id: "claude" });
  await until(
    () =>
      host.core.main.engine === "claude" &&
      !host.core.switching &&
      view().conversation.engine === "claude" &&
      !view().switching,
  );
  return context;
}
test("principal snapshot uses the effective native identity instead of requested configuration", async () => {
  const { host, view, done } = await connected(await setup());
  try {
    const core = host.core;
    core.conversation.model = "requested-model";
    core.conversation.effort = "max";
    core.main.metrics = {
      projectId: "test",
      cwd: ".",
      origin: "test",
      model: "metrics-model",
      effort: "low",
    };
    Object.assign(core.main.session!.capabilities, {
      selectedModel: "effective-model",
      effort: "medium",
    });
    core.notify();
    await until(() => view().principal.model === "effective-model");
    expect(view().principal).toMatchObject({
      model: "effective-model",
      effort: "medium",
    });
    expect(view().conversation).toMatchObject({
      model: "requested-model",
      effort: "max",
    });
    expect(host.snapshot().principal).toMatchObject({
      model: core.identity(core.main).model,
      effort: core.identity(core.main).effort,
    });

    delete core.main.session!.capabilities.selectedModel;
    delete core.main.session!.capabilities.effort;
    core.notify();
    await until(() => view().principal.model === "metrics-model");
    expect(view().principal.effort).toBe("low");
  } finally {
    await done();
  }
});

test("principal snapshot clears unknown effective configuration without borrowing conversation or preferences", async () => {
  const { host, view, done } = await connected(await setup());
  try {
    const core = host.core;
    core.conversation.model = "requested-model";
    core.conversation.effort = "max";
    core.store.setPreference(
      "engine-model-settings:claude",
      JSON.stringify({ model: "preferred-model", effort: "high" }),
    );
    Object.assign(core.main.session!.capabilities, {
      selectedModel: "known-model",
      effort: "low",
    });
    core.notify();
    await until(() => view().principal.model === "known-model");
    delete core.main.session!.capabilities.selectedModel;
    delete core.main.session!.capabilities.effort;
    core.main.metrics = undefined;
    core.notify();
    await until(() => view().principal.model === undefined);
    expect(view().principal.effort).toBeUndefined();
    expect(wire(host.snapshot().principal)).not.toHaveProperty("model");
    expect(wire(host.snapshot().principal)).not.toHaveProperty("effort");
    expect(view().conversation).toMatchObject({
      model: "requested-model",
      effort: "max",
    });
  } finally {
    await done();
  }
});

const antigravity = (store: Store) =>
  store.setPreference("engine", "antigravity");

test.each(["cursor", "opencode", "acp:qwen-code", "acp:kimi-code"] as const)("%s starts disconnected and becomes available after an explicit connection", async (engine) => {
  const { native, host, view, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    expect(host.core.store.preference(`engine-connected:${engine}`)).toBeUndefined();
    expect(
      view().plugins.find((plugin) => plugin.id === engine),
    ).toMatchObject({ connected: false });
    expect(native[engine].sessions).toHaveLength(0);
    await host.handlers.pluginConnect({ id: engine });
    await until(
      () =>
        host.core.main.engine === engine &&
        !host.core.switching &&
        view().plugins.find((plugin) => plugin.id === engine)?.connected ===
          true,
    );
    expect(
      view().plugins.find((plugin) => plugin.id === engine)?.connected,
    ).toBe(true);
    expect(host.core.store.preference(`engine-connected:${engine}`)).toBe("1");
  } finally {
    await done();
  }
});
const rejection = (work: () => unknown) =>
  (async () => work())().then(
    () => undefined,
    (error: Error) => error.message,
  );

test("The host blocks submissions with no connected agent and streams transcript deltas after connection", async () => {
  const { f: harness, native, host, events, last, view } = await setup();
  try {
    const first = await host.handlers.ready(undefined);
    expect(first.snapshot.welcome).toBe(false);
    expect(first.snapshot.plugins.map(plugin => plugin.id)).toEqual([...engines]);
    expect(first.snapshot.plugins.every(plugin => plugin.connected === false)).toBe(true);
    expect(first.transcript).toMatchObject({ reset: true, rows: [] });

    await host.handlers.submit({ text: "hello" });
    await until(() => !!last("restoreDraft"));
    expect(last("restoreDraft")).toEqual({ text: "hello", attachments: [] });
    expect(native.codex.sessions).toHaveLength(0);

    await host.handlers.pluginConnect({ id: "claude" });
    await until(
      () =>
        host.core.main.engine === "claude" &&
        !host.core.switching &&
        view().conversation.engine === "claude" &&
        view().plugins[1]?.probe?.available === true,
    );
    expect(view().conversation.engine).toBe("claude");

    events.length = 0;
    await host.handlers.submit({ text: "hello again" });
    await until(
      () => !host.core.main.busy && native.claude.sessions.length > 0,
    );
    await until(() =>
      events.some(
        (event) =>
          event.name === "transcript" &&
          event.payload.rows.some((row: any) => row.role === "assistant"),
      ),
    );
    const rows = events
      .filter((event) => event.name === "transcript")
      .flatMap((event) => event.payload.rows);
    expect(
      rows.some((row) => row.role === "user" && row.text === "hello again"),
    ).toBe(true);
    expect(
      events.every(
        (event) => event.name !== "transcript" || !event.payload.reset,
      ),
    ).toBe(true);
  } finally {
    setCoreLocale("pt");
    await host.shutdown();
    await harness.cleanup();
  }
});

async function selectMcpServer(context: Awaited<ReturnType<typeof setup>>, name: string) {
  const { host, last } = context;
  await host.handlers.submit({ text: "/mcp" });
  await until(() => !!last("modal")?.choices?.some((choice) => choice.name === name));
  const menu = last("modal")!;
  const server = menu.choices!.find((choice) => choice.name === name)!;
  await host.handlers.modalChoose({ id: menu.id, choiceValue: server.value });
  await until(() => last("modal")?.title === name);
  return last("modal")!;
}

async function setupMcpLogin() {
  let browserUrl = "";
  const context = await connected(await setup({ openExternal: (url) => { browserUrl = url; } }));
  const provider = startFakeProvider();
  const registry = process.env.CODEBUN_REGISTRY_DIR;
  const backend = process.env.CODEBUN_SECRET_STORE;
  process.env.CODEBUN_REGISTRY_DIR = join(context.f.directory, "registry");
  process.env.CODEBUN_SECRET_STORE = "file";
  const close = async () => {
    provider.stop();
    if (registry === undefined) delete process.env.CODEBUN_REGISTRY_DIR;
    else process.env.CODEBUN_REGISTRY_DIR = registry;
    if (backend === undefined) delete process.env.CODEBUN_SECRET_STORE;
    else process.env.CODEBUN_SECRET_STORE = backend;
    await context.done();
  };
  const authorize = async () => {
    await until(() => !!browserUrl);
    const authorization = new URL(browserUrl);
    const callback = new URL(authorization.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", provider.issueCode(browserUrl));
    callback.searchParams.set("state", authorization.searchParams.get("state")!);
    expect((await fetch(callback)).status).toBe(200);
    await until(() => context.events.some((event) => event.name === "mcpRegistryChanged"));
  };
  return { ...context, provider, close, authorize };
}

test("the /mcp menu authenticates a needs-auth server and reloads the relay on the next turn", async () => {
  const context = await setupMcpLogin();
  const { host, native, events, provider } = context;
  const name = "agent-space";
  try {
    const server = await host.handlers.mcpRegistrySave({
      name, enabled: true, scope: "global", transport: "http", url: `${provider.origin}/mcp`, createOnly: true,
    });
    await expect(host.handlers.mcpRegistrySave({ ...server, createOnly: true, url: "https://other.test" }))
      .rejects.toThrow(t("mcp.alreadyAdded", { name }));
    await host.core.send("hello");
    const initialSession = host.core.main.session!;
    initialSession.inspect = async () => [{ kind: "mcp", name, origin: "Claude Code", status: "needs-auth" }];
    const actions = await selectMcpServer(context, name);
    expect(actions.choices?.map((choice) => choice.value)).toEqual(["login", "test"]);
    expect(actions.text).toContain(host.core.conversation.workspace.name);
    expect(actions.text).toContain("Claude Code · " + t("mcp.loginRequired"));
    await host.handlers.modalChoose({ id: actions.id, choiceValue: "login" });
    await context.authorize();
    expect(host.core.main.session).toBe(initialSession);
    expect((await host.handlers.mcpRegistryTest({ name })).tools.map((tool) => tool.name)).toEqual(["echo"]);
    const signedIn = await selectMcpServer(context, name);
    expect(signedIn.choices?.map((choice) => choice.value)).toEqual(["test", "logout"]);
    expect(signedIn.text).toContain(t("mcp.reloadPending"));
    expect((await host.handlers.mcpRegistryList(undefined)).access[name]?.sessions[0]?.state).toBe("reload");
    await host.core.send("use echo");
    expect(native.claude.sessions.at(-1)?.options.mcp?.[name]).toMatchObject({ type: "stdio", args: ["mcp-relay", name] });
    host.core.main.session!.inspect = async () => [{ kind: "mcp", name, origin: "Claude Code", status: "failed" }];
    const failed = await selectMcpServer(context, name);
    expect(failed.text).toContain(t("mcp.connectionFailed"));
    expect(failed.text).toContain(t("mcp.signedIn"));
    expect(JSON.stringify(events)).not.toContain("access-1");
    await host.handlers.mcpOAuthSignOut({ name });
    await host.core.send("next");
    expect(native.claude.sessions.at(-1)?.options.mcp?.[name]).toBeUndefined();
  } finally {
    await context.close();
  }
});

test("/mcp reports session access separately from project eligibility and server tests", async () => {
  const { host, provider, close } = await setupMcpLogin();
  const name = "shared";
  const access = async () => (await host.handlers.mcpRegistryList(undefined)).access[name]!;
  try {
    await host.handlers.mcpRegistrySave({
      name, enabled: true, scope: "global", transport: "http", url: `${provider.origin}/mcp`,
    });
    const workspace = host.core.conversation.workspace;
    host.core.store.setPreference(spacesKey, JSON.stringify({
      spaces: ["default", "Trabalho"].map(name => ({ id: name, name, icon: "Layers", color: "accent" })),
      membership: { [workspace.id]: "Trabalho" },
    }));
    saveAgentAccount(host.core.store, workspace.id, { engine: "claude", tag: "Equipe" });
    host.core.setAvailability("space", { agents: ["claude"] });
    const initial = await access();
    expect(initial.workspace).toBe("Trabalho / " + workspace.name);
    expect(initial.eligible).toEqual(["Claude Code · Equipe"]);
    expect(initial.sessions[0]?.state).toBe("reload");
    await host.core.send("hello");
    const session = host.core.main.session!;
    session.inspect = async () => [{ kind: "mcp", name, origin: "Claude Code", status: "connected" }];
    expect((await access()).sessions).toEqual([
      { agent: "Claude Code · Equipe", workspace: initial.workspace, state: "connected", label: t("mcp.connected") },
    ]);
    session.inspect = async () => [{ kind: "mcp", name, origin: "ACP", status: "https://secret.invalid" }];
    const unknown = await access();
    expect(unknown.sessions[0]?.state).toBe("unknown");
    expect(JSON.stringify(unknown)).not.toContain("secret.invalid");
    session.inspect = async () => [{ kind: "mcp", name, origin: "Codex", mcpToolCount: 5, status: "5 tools" }];
    expect((await access()).sessions[0]?.state).toBe("tools");
    session.inspect = () => new Promise(() => {});
    expect((await access()).sessions[0]?.state).toBe("unknown");
    session.inspect = async () => { throw new Error("no status"); };
    expect((await access()).sessions[0]?.state).toBe("unknown");
    await host.handlers.mcpRegistryToggle({ name, enabled: false, projectPath: activeRoot(workspace).path });
    expect(await access()).toEqual({ workspace: initial.workspace, eligible: [], sessions: [] });
    await host.core.send("next");
    expect(host.core.main.managedMcpNames).not.toContain(name);
  } finally {
    await close();
  }
});

test("/mcp shows a delegate by name and keeps its session separate from the principal", async () => {
  const { host, native, provider, close } = await setupMcpLogin();
  const name = "shared";
  try {
    await host.handlers.mcpRegistrySave({
      name, enabled: true, scope: "global", transport: "http", url: `${provider.origin}/mcp`,
    });
    await host.core.send("hello");
    host.core.main.session!.inspect = async () => [{ kind: "mcp", name, origin: "Claude Code", status: "pending" }];
    native.claude.hold = true;
    await host.core.spawn(host.core.main.id, { name: "Lia", engine: "claude", prompt: "Inspect the project" });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    const delegate = native.claude.sessions.at(-1)!;
    delegate.session.inspect = async () => [{ kind: "mcp", name, origin: "Claude Code", status: "connected" }];
    const registry = await host.handlers.mcpRegistryList(undefined);
    expect(registry.access[name]?.sessions.map(({ agent, state }) => [agent, state])).toEqual([
      ["Claude Code", "pending"],
      ["Lia · Claude Code", "connected"],
    ]);
  } finally {
    native.claude.sessions.at(-1)?.wait?.resolve({ text: "done", status: "completed" });
    await close();
  }
});

test("/mcp with a native server name offers a project import before browser sign-in", async () => {
  const { host, f: harness, provider, last, close, authorize } = await setupMcpLogin();
  const name = "importable-service";
  try {
    const declaration = { mcpServers: { [name]: { type: "http", url: `${provider.origin}/mcp` } } };
    const source = join(harness.repo, ".mcp.json");
    await writeFile(source, JSON.stringify(declaration));
    await host.handlers.submit({ text: `/mcp ${name}` });
    await until(() => last("modal")?.title === name);
    const actions = last("modal")!;
    expect(actions.choices?.map((choice) => choice.value)).toEqual(["import"]);
    expect((await host.handlers.mcpRegistryList(undefined)).servers).toHaveLength(0);
    await host.handlers.modalChoose({ id: actions.id, choiceValue: "import" });
    await authorize();
    expect((await host.handlers.mcpRegistryList(undefined)).servers[0]).toMatchObject({
      name, scope: "project", projectPath: harness.repo, signIn: "signed-in",
    });
    expect(readFileSync(source, "utf8")).toBe(JSON.stringify(declaration));
  } finally {
    await close();
  }
});

test("limits, locale and slash-command menus round-trip through the host", async () => {
  const { f: harness, host, last, view } = await setup();
  try {
    await host.handlers.ready(undefined);
    await host.handlers.setLimits({ maxActors: 7 });
    await host.handlers.setLocale({ locale: "en" });
    await until(() => view().locale === "en");
    expect(view().limits).toEqual({ maxActors: 7, maxDepth: 2 });
    expect(() => host.handlers.setLimits({ maxActors: 99 })).toThrow(
      /Invalid limits/,
    );

    await host.handlers.submit({ text: "/sessions" });
    await until(() => !!last("modal"));
    const modal = last("modal")!;
    expect(modal.choices?.length).toBe(1);
    expect((await host.handlers.sessions(undefined))[0]).toMatchObject({
      current: true,
      heldElsewhere: false,
    });
    expect(
      (await host.handlers.fileList({ path: harness.repo })).map(
        (fileEntry) => fileEntry.name,
      ),
    ).toContain("main.txt");
    expect(host.handlers.pluginDisconnect({ id: "codex" })).toBeUndefined();
  } finally {
    setCoreLocale("pt");
    await host.shutdown();
    await harness.cleanup();
  }
});

test("repository status crosses the plugin RPC as JSON, with the branch and an ignored folder as one entry", async () => {
  const { f: harness, host, done } = await setup();
  try {
    await writeFile(join(harness.repo, "main.txt"), "changed\n");
    await writeFile(join(harness.repo, "new.txt"), "x");
    await writeFile(join(harness.repo, "ignored.txt"), "x");
    await writeFile(
      join(harness.repo, ".gitignore"),
      "ignored.txt\nnode_modules/\n",
    );
    await mkdir(join(harness.repo, "node_modules/pkg"), { recursive: true });
    await writeFile(join(harness.repo, "node_modules/pkg/a.js"), "a");
    await writeFile(join(harness.repo, "node_modules/pkg/b.js"), "b");
    const status = wire(await repositoryStatus(host, harness.repo))!;
    expect(status.marks).toEqual({
      [join(harness.repo, ".gitignore")]: "M",
      [join(harness.repo, "main.txt")]: "M",
      [join(harness.repo, "new.txt")]: "U",
    });
    expect(status.ignored.sort()).toEqual([
      join(harness.repo, "ignored.txt"),
      join(harness.repo, "node_modules"),
    ]);
    expect(status.branch).toBe(
      await run(["git", "branch", "--show-current"], harness.repo),
    );
    expect(status.branch).toBeTruthy();
  } finally {
    await done();
  }
});

test("searchText answers paths from the active root; searchSessions reads the open workspace's history", async () => {
  const { f: harness, host, done } = await setup();
  try {
    await mkdir(join(harness.repo, "src"));
    await writeFile(join(harness.repo, "src/new.ts"), "const second = 2;\n");
    const matches = wire(await host.handlers.searchText({ query: "second" }));
    expect(
      matches.map((match) => `${match.path}:${match.line}`).sort(),
    ).toEqual(["main.txt:2", "src/new.ts:1"]);
    const { id } = host.core.conversation;
    host.core.store.addMessage(
      id,
      "main",
      { role: "user", content: "where is the coupon ceiling?" },
    );
    expect(
      wire(await host.handlers.searchSessions({ query: "COUPON" })).results,
    ).toMatchObject([{ id, snippet: "where is the coupon ceiling?" }]);
  } finally {
    await done();
  }
});

test("files and folders are made, renamed, moved and sent to the trash, inside the workspace and never a root", async () => {
  const { f: harness, host, done } = await setup();
  try {
    const invalid = t("composer.invalidPath");
    await host.handlers.fileCreate({
      path: join(harness.repo, "src"),
      directory: true,
    });
    await host.handlers.fileCreate({ path: join(harness.repo, "src/a.txt") });
    expect(await Bun.file(join(harness.repo, "src/a.txt")).text()).toBe("");
    expect(
      await rejection(() =>
        host.handlers.fileCreate({ path: join(harness.repo, "src/a.txt") }),
      ),
    ).toBe(t("files.exists"));
    expect(
      await rejection(() =>
        host.handlers.fileCreate({ path: join(harness.directory, "b.txt") }),
      ),
    ).toBe(invalid);
    await host.handlers.fileRename({
      from: join(harness.repo, "src/a.txt"),
      to: join(harness.repo, "src/b.txt"),
    });
    await host.handlers.fileRename({
      from: join(harness.repo, "src/b.txt"),
      to: join(harness.repo, "deep/er/b.txt"),
    });
    expect(await Bun.file(join(harness.repo, "deep/er/b.txt")).exists()).toBe(
      true,
    );
    expect(
      await rejection(() =>
        host.handlers.fileRename({
          from: join(harness.repo, "main.txt"),
          to: join(harness.repo, "deep/er/b.txt"),
        }),
      ),
    ).toBe(t("files.exists"));
    expect(
      await rejection(() =>
        host.handlers.fileRename({
          from: harness.repo,
          to: join(harness.directory, "moved"),
        }),
      ),
    ).toBe(invalid);
    expect(
      await rejection(() =>
        host.handlers.fileRename({
          from: join(harness.repo, "main.txt"),
          to: join(harness.directory, "out.txt"),
        }),
      ),
    ).toBe(invalid);
    await host.handlers.fileTrash({ path: join(harness.repo, "deep") });
    expect(await Bun.file(join(harness.repo, "deep/er/b.txt")).exists()).toBe(
      false,
    );
    expect(await readdir(join(harness.directory, "Trash/files"))).toEqual([
      "deep",
    ]);
    expect(
      await Bun.file(
        join(harness.directory, "Trash/info/deep.trashinfo"),
      ).text(),
    ).toContain(`Path=${join(harness.repo, "deep")}`);
    await host.handlers.fileCreate({
      path: join(harness.repo, "deep"),
      directory: true,
    });
    await host.handlers.fileTrash({ path: join(harness.repo, "deep") });
    expect(
      (await readdir(join(harness.directory, "Trash/files"))).sort(),
    ).toEqual(["deep", "deep.2"]);
    expect(
      await rejection(() => host.handlers.fileTrash({ path: harness.repo })),
    ).toBe(invalid);
    expect(
      await rejection(() =>
        host.handlers.fileTrash({ path: harness.directory }),
      ),
    ).toBe(invalid);
    await writeFile(join(harness.repo, "pic.bin"), Buffer.from([0, 1, 2]));
    expect(
      await host.handlers.readFileBase64({ path: join(harness.repo, "pic.bin") }),
    ).toBe("AAEC");
    expect(
      await rejection(() =>
        host.handlers.readFileBase64({ path: join(harness.directory, "out.txt") }),
      ),
    ).toBe(invalid);
  } finally {
    await done();
  }
});

test("image reads accept the attachment size limit while other files keep their lower limit", async () => {
  const { f: harness, host, done } = await setup();
  const attachmentLimit = 25 * 1024 * 1024;
  const picture = join(harness.repo, "photo.JPEG");
  const binary = join(harness.repo, "photo.bin");
  try {
    await writeFile(picture, "");
    await truncate(picture, attachmentLimit);
    const encoded = await host.handlers.readFileBase64({ path: picture });
    expect(encoded.length).toBe(Math.ceil(attachmentLimit / 3) * 4);
    await truncate(picture, attachmentLimit + 1);
    await expect(host.handlers.readFileBase64({ path: picture })).rejects.toThrow();
    await rename(picture, binary);
    await truncate(binary, attachmentLimit);
    await expect(host.handlers.readFileBase64({ path: binary })).rejects.toThrow();
  } finally {
    await done();
  }
});

test("reviewed replacement rewrites only approved files, with smart case and literal replacement", async () => {
  const { f: harness, host, done } = await setup();
  try {
    await mkdir(join(harness.repo, "src"));
    await writeFile(
      join(harness.repo, "src/new.ts"),
      "const Second = 2; // second\n",
    );
    await writeFile(
      join(harness.repo, "bin.dat"),
      Buffer.from([0, 115, 101, 99, 111, 110, 100]),
    );
    const rootId = host.core.conversation.workspace.folders.find(
      (root) => root.path === harness.repo,
    )!.id;
    const first = await host.handlers.replacePreview({
      rootId,
      query: "second",
      replacement: "2nd",
      paths: ["main.txt", "src/new.ts"],
    });
    expect(
      await host.handlers.replaceApply({ rootId, id: first.id }),
    ).toMatchObject({ files: 2, replaced: 3 });
    expect(await Bun.file(join(harness.repo, "main.txt")).text()).toBe(
      "first\n2nd\nthird\n",
    );
    expect(await Bun.file(join(harness.repo, "src/new.ts")).text()).toBe(
      "const 2nd = 2; // 2nd\n",
    );
    expect(await Bun.file(join(harness.repo, "bin.dat")).bytes()).toEqual(
      new Uint8Array([0, 115, 101, 99, 111, 110, 100]),
    );
    await writeFile(join(harness.repo, "src/new.ts"), "First first\n");
    await expect(
      host.handlers.replacePreview({
        rootId,
        query: "First",
        replacement: "$&",
        paths: ["../outside.txt"],
      }),
    ).rejects.toThrow();
    const second = await host.handlers.replacePreview({
      rootId,
      query: "First",
      replacement: "$&",
      paths: ["src/new.ts"],
    });
    expect(
      await host.handlers.replaceApply({ rootId, id: second.id }),
    ).toMatchObject({ files: 1, replaced: 1 });
    expect(await Bun.file(join(harness.repo, "src/new.ts")).text()).toBe(
      "$& first\n",
    );
    expect(await Bun.file(join(harness.repo, "main.txt")).text()).toBe(
      "first\n2nd\nthird\n",
    );
    await expect(
      host.handlers.replacePreview({
        rootId,
        query: "f",
        replacement: "x",
        paths: ["main.txt"],
      }),
    ).rejects.toThrow();
  } finally {
    await done();
  }
});

test("repository ranges decorate tracked files and skip untracked and out-of-workspace paths", async () => {
  const { f: harness, host, done } = await setup();
  try {
    await writeFile(
      join(harness.repo, "main.txt"),
      "first\nSECOND\nthird\nfourth\n",
    );
    await writeFile(join(harness.repo, "new.txt"), "x");
    expect(
      await repositoryRanges(host, join(harness.repo, "main.txt")),
    ).toEqual([
      { line: 2, count: 1, kind: "modified" },
      { line: 4, count: 1, kind: "added" },
    ]);
    expect(await repositoryRanges(host, join(harness.repo, "new.txt"))).toEqual(
      [],
    );
    await writeFile(join(harness.directory, "outside.txt"), "kept");
    expect(
      await repositoryRanges(host, join(harness.directory, "outside.txt")),
    ).toEqual([]);
    host.handlers.featureEnable({ id: "git", enabled: false });
    await expect(
      repositoryRanges(host, join(harness.repo, "main.txt")),
    ).rejects.toThrow();
    expect(
      await host.handlers.fileRead({ path: join(harness.repo, "main.txt") }),
    ).toMatchObject({ text: "first\nSECOND\nthird\nfourth\n" });
  } finally {
    await done();
  }
});

test("quitting with a terminal open pushes nothing more, and a push that throws does not escape the timer", async () => {
  const shell = process.env.SHELL;
  process.env.SHELL = "/bin/sh";
  const { host, done, view } = await setup();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  let closed = false;
  try {
    await host.handlers.ready(undefined);
    const snapshot = host.snapshot.bind(host);
    let fail = true;
    let built = 0;
    host.snapshot = () => {
      built++;
      if (fail) throw new Error("no snapshot now");
      return snapshot();
    };
    host.core.notify();
    await until(() => logged.mock.calls.length > 0);
    expect(logged.mock.calls[0]).toEqual([
      `[snapshot session ${host.core.conversation.id}] no snapshot now`,
    ]);
    fail = false;
    host.handlers.setLimits({ maxActors: 5 });
    await until(() => view().limits.maxActors === 5);

    await host.handlers.terminalOpen({ cols: 80, rows: 24 });
    await until(() => view().terminals.length === 1);
    built = 0;
    closed = true;
    await host.shutdown();
    await Bun.sleep(60);
    expect(built).toBe(0);
  } finally {
    logged.mockRestore();
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
    setCoreLocale("pt");
    if (!closed) await done();
  }
});

test("a close from outside goes ahead unless the page reported unsaved files; then it only asks, and the host keeps working", async () => {
  const { f: harness, host, events, view } = await setup();
  const closes: string[] = [];
  (host as any).options.window = (action: string) => closes.push(action);
  const asked = () =>
    events.filter((event) => event.name === "closeRequested").length;
  try {
    await host.handlers.ready(undefined);
    expect(host.closeRequest()).toBe(true);
    expect(asked()).toBe(0);

    await host.handlers.setUnsavedFileCount({ count: 2 });
    expect(host.closeRequest()).toBe(false);
    expect(asked()).toBe(1);
    await host.handlers.submit({ text: "/quit" });
    await until(() => asked() === 2);
    expect(closes).toEqual([]);

    host.handlers.setLimits({ maxActors: 6 });
    await until(() => view().limits.maxActors === 6);
    expect(
      await host.handlers.fileList({
        path: host.core.conversation.workspace.folders[0]!.path,
      }),
    ).toBeArray();

    await host.handlers.ready(undefined);
    expect(host.closeRequest()).toBe(true);
    await host.handlers.setUnsavedFileCount({ count: 1 });
    await host.handlers.setUnsavedFileCount({ count: 0 });
    await host.handlers.submit({ text: "/quit" });
    await until(() => closes.length === 1);
    expect(asked()).toBe(2);

    await host.handlers.setUnsavedFileCount({ count: 3 });
    const shutdown = host.shutdown();
    expect(host.closeRequest()).toBe(true);
    await shutdown;
    expect(asked()).toBe(2);
  } finally {
    setCoreLocale("pt");
    await harness.cleanup();
  }
});

test("a session or workspace switch pushes nothing from in between, and an unknown session leaves the host as it was", async () => {
  const { f: harness, host, events, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const first = host.core;
    expect(
      await rejection(() =>
        host.handlers.sessionOpen({ id: "no-such-conversation" }),
      ),
    ).toBe(t("core.conversationNotFound"));
    expect(host.core).toBe(first);
    expect(host.snapshot().conversation.id).toBe(first.conversation.id);
    await host.handlers.saveDraft({ text: "started", attachments: [] });

    events.length = 0;
    const seen = new Set([first.conversation.id]);
    for (const work of [
      () => host.handlers.sessionNew(undefined),
      () => host.handlers.workspaceOpen({ path: harness.repo }),
    ]) {
      let over = false;
      const switching = (async () => work())().finally(() => (over = true));
      while (!over) {
        (host as any).push();
        await new Promise((resolve) => setImmediate(resolve));
      }
      await switching;
    }
    await Bun.sleep(40);
    expect(host.core).not.toBe(first);
    const transcripts = events.filter((event) => event.name === "transcript");
    expect(transcripts.length).toBeGreaterThan(0);
    for (const { payload } of transcripts) {
      if (!seen.has(payload.conversationId)) expect(payload.reset).toBe(true);
      seen.add(payload.conversationId);
    }
  } finally {
    await done();
  }
});

test("signing in to a plugin that is not connected ends in the success toast", async () => {
  const { native, host, toasts, done, view } = await setup({
    seed: antigravity,
  });
  try {
    await host.handlers.ready(undefined);
    expect(host.core.main.engine).toBe("antigravity");
    await until(() => !!view().plugins[2]?.probe);
    const slow = deferred<Probe>();
    native.antigravity.probe = () => slow.promise;
    const terminal = await host.handlers.login({ engine: "antigravity" });
    expect(terminal).toMatchObject({ kind: "login", engine: "antigravity" });
    await until(() => toasts().length > 0);
    expect(toasts()).toEqual([
      { kind: "info", text: t("host.loginDone", { name: "Antigravity" }) },
    ]);
    expect(native.antigravity.sessions).toHaveLength(0);
    await until(() => view().terminals[0]?.exitCode === 0);
    expect(view().plugins[2]!.probe).toBeUndefined();
    expect(view().plugins[0]!.probe).toBeDefined();
    slow.resolve({
      engine: "antigravity",
      available: true,
      version: "fixture",
      auth: "signed in",
    });
    await until(() => view().plugins[2]?.probe?.auth === "signed in");
  } finally {
    await done();
  }
});

test("A failed login releases the login guard for the next attempt", async () => {
  const { f: harness, host, toasts, done } = await setup({ seed: antigravity });
  try {
    await host.handlers.ready(undefined);
    await rename(harness.repo, `${harness.repo}.away`);
    expect(
      await rejection(() => host.handlers.login({ engine: "antigravity" })),
    ).toBe(t("workspace.activeUnavailable"));
    await rename(`${harness.repo}.away`, harness.repo);
    expect(
      await rejection(() => host.handlers.login({ engine: "antigravity" })),
    ).toBeUndefined();
    await until(() => toasts().length > 0);
    expect(toasts()[0].kind).toBe("info");
  } finally {
    await done();
  }
});

test("The login terminal opens even when the active turn cannot be stopped", async () => {
  const { native, host, toasts, done } = await setup({
    seed: antigravity,
    login: "sleep 0.3",
  });
  try {
    await host.handlers.ready(undefined);
    native.antigravity.hold = true;
    await host.handlers.pluginConnect({ id: "antigravity" });
    await host.handlers.submit({ text: "work" });
    await until(() => !!native.antigravity.sessions.at(-1)?.wait);
    native.antigravity.sessions.at(-1)!.session.interrupt = async () => {
      throw new Error("will not stop");
    };
    await host.handlers.login({ engine: "antigravity" });
    await until(() => toasts().some((toast) => toast.kind === "info"));
    expect(toasts()).toEqual([
      { kind: "error", text: "will not stop" },
      { kind: "info", text: t("host.loginDone", { name: "Antigravity" }) },
    ]);
    expect(
      await rejection(() => host.handlers.login({ engine: "antigravity" })),
    ).toBeUndefined();
  } finally {
    for (const session of native.antigravity.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("taskMessage rejects without a toast when the task does not exist", async () => {
  const { host, toasts, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    expect(
      await rejection(() =>
        host.handlers.taskMessage({ id: "nope", text: "hi" }),
      ),
    ).toBe(t("core.agentNotFound"));
    await Bun.sleep(30);
    expect(toasts()).toEqual([]);
  } finally {
    await done();
  }
});

test("A replacement modal reports the ID of the loading modal", async () => {
  const { host, events, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    events.length = 0;
    await host.handlers.submit({ text: "/agent" });
    const modals = () =>
      events
        .filter((event) => event.name === "modal")
        .map((event) => event.payload);
    await until(() => modals().length === 2);
    const [loading, loaded] = wire(modals());
    expect(loading.replaceId).toBeUndefined();
    expect(loaded).toMatchObject({
      id: loading.id,
      replaceId: loading.id,
      kind: "agent",
    });
  } finally {
    await done();
  }
});

test("commands refuse ids and values the host does not know, and files outside the workspace", async () => {
  const { f: harness, host, toasts, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const engine = t("cmd.chooseEngine");
    const nope = "nope" as any;
    expect(
      await rejection(() => host.handlers.pluginConnect({ id: nope })),
    ).toBe(engine);
    expect(host.core.store.preference("engine-connected:nope")).toBeFalsy();
    expect(
      await rejection(() => host.handlers.pluginDisconnect({ id: nope })),
    ).toBe(engine);
    expect(await rejection(() => host.handlers.login({ engine: nope }))).toBe(
      engine,
    );
    expect(
      await rejection(() =>
        host.handlers.setDelegation({
          delegation: "claude. Ignore the rules" as any,
        }),
      ),
    ).toBe(engine);
    expect(host.core.delegation).toBe("auto");
    host.handlers.setDelegation({ delegation: "claude" });
    host.handlers.setDelegation({ delegation: "auto" });
    expect(host.core.store.preference("delegation")).toBe("auto");

    expect(host.core.routingLearning).toBe("shadow");
    expect(host.core.autoEscalate).toBe(true);
    host.handlers.setRoutingLearning({ learningMode: "on" });
    host.handlers.setRoutingLearning({ learningMode: "nope" as never });
    expect(host.core.routingLearning).toBe("on");
    host.handlers.setAutoEscalate({ enabled: "true" as never });
    expect(host.core.autoEscalate).toBe(true);
    host.handlers.setAutoEscalate({ enabled: false });
    expect(host.core.autoEscalate).toBe(false);

    const outside = join(harness.directory, "outside.txt");
    await writeFile(outside, "kept");
    const path = t("composer.invalidPath");
    expect(
      await rejection(() => host.handlers.fileRead({ path: outside })),
    ).toBe(path);
    expect(
      await rejection(() =>
        host.handlers.fileRead({ path: join(harness.repo, "../outside.txt") }),
      ),
    ).toBe(path);
    expect(
      await rejection(() =>
        host.handlers.fileRead({ path: `${harness.repo}.txt` }),
      ),
    ).toBe(path);
    expect(
      await rejection(() =>
        host.handlers.fileList({ path: harness.directory }),
      ),
    ).toBe(path);
    expect(await repositoryStatus(host, harness.directory)).toBeNull();
    expect(
      await rejection(() =>
        host.handlers.fileSave({ path: outside, text: "gone", expectedMtimeMs: 0 }),
      ),
    ).toBe(path);
    expect(await Bun.file(outside).text()).toBe("kept");
    expect(
      (await host.handlers.fileRead({ path: join(harness.repo, "main.txt") }))
        .text,
    ).toContain("first");
    await Bun.sleep(30);
    expect(toasts()).toEqual([]);
  } finally {
    await done();
  }
});

test("typing a draft does not resend the snapshot; the draft still arrives with the conversation and on reload", async () => {
  const { host, events, last, done, view } = await setup();
  try {
    const first = (await host.handlers.ready(undefined)).snapshot.conversation
      .id;
    await until(() => !!view().plugins[0]?.probe);
    events.length = 0;
    await host.handlers.saveDraft({ text: "half a thought", attachments: [] });
    host.core.notify();
    await Bun.sleep(60);
    expect(events.filter((event) => event.name === "snapshot")).toEqual([]);
    host.handlers.setLimits({ maxActors: 5 });
    await until(() => view().limits.maxActors === 5);
    expect(Object.keys(last("snapshot")!).sort()).toEqual([
      "limits",
      "revision",
    ]);
    expect((await host.handlers.ready(undefined)).snapshot.draft.text).toBe(
      "half a thought",
    );

    await host.handlers.sessionNew(undefined);
    await until(() => view().conversation.id !== first);
    expect(view().draft.text).toBe("");
    await host.handlers.sessionOpen({ id: first });
    await until(() => view().conversation.id === first);
    expect(view().draft.text).toBe("half a thought");
  } finally {
    await done();
  }
});

test("a draft save rolls back the text if the attachments write fails", async () => {
  const { host, view, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    await host.handlers.saveDraft({ text: "previous draft", attachments: [] });
    const attachmentsKey = `attachments:${view().conversation.id}`;
    const store = host.core.store;
    const setPreference = store.setPreference.bind(store);
    using preferenceWrite = spyOn(store, "setPreference").mockImplementation((key, preference) => {
      if (key === attachmentsKey) throw new Error("database is locked");
      return setPreference(key, preference);
    });

    expect(await rejection(() =>
      host.handlers.saveDraft({ text: "pending draft", attachments: [] }),
    )).toBe("database is locked");
    expect(store.preference(`draft:${view().conversation.id}`)).toBe("previous draft");
    expect(preferenceWrite).toHaveBeenCalledWith(attachmentsKey, "[]");
  } finally {
    await done();
  }
});

test("steer clears only a matching accepted draft and restores rejected text", async () => {
  const { host, view, last, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const accepted = deferred<boolean>();
    const steer = spyOn(host.core, "steer").mockImplementation(() => accepted.promise);
    const saveDraft = (text: string) => host.handlers.saveDraft({ text, attachments: [] });
    const persistedDraft = () => host.core.store.preference(`draft:${view().conversation.id}`);

    await saveDraft("send now");
    await host.handlers.steer({ text: "send now" });
    accepted.resolve(true);
    await until(() => persistedDraft() === "");

    const next = deferred<boolean>();
    steer.mockImplementation(() => next.promise);
    await saveDraft("second request");
    await host.handlers.steer({ text: "second request" });
    await saveDraft("new draft");
    next.resolve(true);
    await next.promise;
    expect(persistedDraft()).toBe("new draft");

    steer.mockResolvedValue(false);
    await host.handlers.steer({ text: "rejected request" });
    await until(() => !!last("restoreDraft"));
    expect(last("restoreDraft")).toEqual({ text: "rejected request", attachments: [] });
    expect(persistedDraft()).toBe("new draft");
  } finally {
    await done();
  }
});

test("a plugin cannot be disconnected while a switch to it is opening or its session may still be alive", async () => {
  const { native, host, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const gate = deferred<void>();
    const open = native.claude.open.bind(native.claude);
    native.claude.open = async (options, sink) => {
      await gate.promise;
      return open(options, sink);
    };
    await host.handlers.pluginConnect({ id: "claude" });
    await until(() => host.core.switchTarget?.engine === "claude");
    expect(host.core.main.engine).toBe("codex");
    const working = t("host.pluginWorking", { name: "Claude Code" });
    expect(
      await rejection(() => host.handlers.pluginDisconnect({ id: "claude" })),
    ).toBe(working);
    gate.resolve();
    await until(
      () => host.core.main.engine === "claude" && !host.core.switching,
    );
    host.core.main.state = "unknown";
    expect(
      await rejection(() => host.handlers.pluginDisconnect({ id: "claude" })),
    ).toBe(working);
    host.core.main.state = "idle";
    expect(
      await rejection(() => host.handlers.pluginDisconnect({ id: "claude" })),
    ).toBeUndefined();
  } finally {
    await done();
  }
});

test("changing the language rewrites the idle notice and asks the plugins again", async () => {
  const { native, host, done, view } = await setup();
  try {
    await host.handlers.ready(undefined);
    await host.handlers.setLocale({ locale: "pt" });
    expect(host.core.notice).toBe("Pronto");
    let probed = 0;
    const probe = native.codex.probe.bind(native.codex);
    native.codex.probe = () => {
      probed++;
      return probe();
    };
    await host.handlers.setLocale({ locale: "en" });
    await until(() => view().locale === "en");
    expect(view().notice).toBe("Ready");
    expect(probed).toBe(1);
  } finally {
    await done();
  }
});

test("New session reopens today's empty session instead of stacking another, even on a double click", async () => {
  const { host, done } = await setup();
  try {
    const first = (await host.handlers.ready(undefined)).snapshot.conversation
      .id;
    await host.handlers.sessionNew(undefined);
    expect(host.core.conversation.id).toBe(first);

    await host.handlers.saveDraft({ text: "started", attachments: [] });
    await Promise.all([
      host.handlers.sessionNew(undefined),
      host.handlers.sessionNew(undefined),
    ]);
    const second = host.core.conversation.id;
    expect(second).not.toBe(first);
    expect(await host.handlers.sessions(undefined)).toHaveLength(2);

    await host.handlers.sessionOpen({ id: first });
    await host.handlers.sessionNew(undefined);
    expect(host.core.conversation.id).toBe(second);

    const twoDaysMs = 2 * 86_400_000;
    host.core.conversation.createdAt = new Date(
      Date.now() - twoDaysMs,
    ).toISOString();
    host.core.store.saveConversation(host.core.conversation);
    await host.handlers.sessionOpen({ id: first });
    await host.handlers.sessionNew(undefined);
    expect([first, second]).not.toContain(host.core.conversation.id);
  } finally {
    await done();
  }
});

test("no agent CLI is probed at start-up or on a session switch until a screen asks; from then on a switch asks again", async () => {
  const { native, host, done, view } = await setup({ quiet: true });
  try {
    let probed = 0;
    const probe = native.codex.probe.bind(native.codex);
    native.codex.probe = () => (probed++, probe());
    await host.handlers.ready(undefined);
    expect(view().plugins[0]!.probe).toBeUndefined();
    expect(view().rtk).toBeUndefined();
    await host.handlers.sessionNew(undefined);
    await Bun.sleep(30);
    expect(probed).toBe(0);
    host.handlers.pluginsRefresh(undefined);
    await until(() => !!view().plugins[0]?.probe && !!view().rtk);
    expect(probed).toBe(1);
    await host.handlers.saveDraft({ text: "started", attachments: [] });
    await host.handlers.sessionNew(undefined);
    await until(() => probed === 2);
  } finally {
    await done();
  }
});

test("A snapshot push skips the transcript read when storage writes have not changed", async () => {
  const { host, done, events } = await setup();
  try {
    await host.handlers.ready(undefined);
    const store = host.core.store;
    let reads = 0;
    let touched = 0;
    const transcript = store.transcript.bind(store);
    store.transcript = (...args) => (reads++, transcript(...args));
    const transcriptRows = store.transcriptRows.bind(store);
    store.transcriptRows = (...args) => (touched++, transcriptRows(...args));
    host.core.notice = "only the snapshot";
    host.core.notify();
    await until(() => events.at(-1)?.payload?.notice === "only the snapshot");
    expect(reads + touched).toBe(0);
    host.core.announce("a row");
    await until(() =>
      events.some(
        (event) =>
          event.name === "transcript" &&
          event.payload.rows.some(
            (row: { text: string }) => row.text === "a row",
          ),
      ),
    );
    expect(reads).toBe(0);
    expect(touched).toBe(1);
  } finally {
    await done();
  }
});

test("streamed rows send only suffixes; edits and the sliding window keep full rows", async () => {
  const { host, done, events } = await setup();
  try {
    const initial = await host.handlers.ready(undefined);
    const store = host.core.store;
    const id = host.core.conversation.id;
    const actor = host.core.main.id;
    let windowReads = 0;
    const transcript = store.transcript.bind(store);
    store.transcript = (...args) => (windowReads++, transcript(...args));
    const start = store.transcriptStart.bind(store);
    store.transcriptStart = (...args) => (windowReads++, start(...args));
    const last = () =>
      events.findLast((event) => event.name === "transcript")?.payload ?? {
        rows: [],
      };
    const reply = store.addMessage(id, actor, { role: "assistant", content: "Olá 🧑" });
    const reasoning = store.addMessage(id, actor, { role: "reasoning", content: "Lendo" });
    host.core.notify();
    await until(() =>
      last().rows.some((row: { id: number }) => row.id === reply),
    );
    expect(last().sequence).toBe(initial.transcript.sequence! + 1);
    const baseSequence = last().sequence;
    store.updateMessage(reply, "Olá 🧑‍💻");
    store.updateMessage(reply, "Olá 🧑‍💻 e 世界");
    store.updateMessage(reasoning, "Lendo e\u0301");
    host.core.notify();
    await until(() => last().sequence > baseSequence);
    expect(last()).toMatchObject({
      sequence: baseSequence + 1,
      reset: false,
      rows: [],
      appends: [
        { id: reply, text: "‍💻 e 世界" },
        { id: reasoning, text: " e\u0301" },
      ],
    });
    store.updateMessage(reply, "Olá 🧑");
    store.updateMessage(reasoning, "Li!");
    host.core.notify();
    await until(() => last().sequence > baseSequence + 1);
    expect(last().appends).toBeUndefined();
    expect(last().rows.map((row: { text: string }) => row.text)).toEqual(["Olá 🧑", "Li!"]);

    const addedRows = principalTranscriptRowLimit + 1;
    for (let index = 0; index < addedRows; index++)
      store.addMessage(id, actor, { role: "assistant", content: `row ${index}` });
    store.updateMessage(reasoning, "Li! Fora da janela");
    host.core.notify();
    await until(() =>
      last().rows.some((row: { text: string }) => row.text === `row ${addedRows - 1}`),
    );
    expect(last().appends).toBeUndefined();
    expect(windowReads).toBe(0);
    const window = host.core.messages();
    expect(last().firstVisibleMessageId).toBe(window[0]!.id);
    expect(
      last().rows.every((row: { id: number }) => row.id >= window[0]!.id),
    ).toBe(true);
    const reloaded = await host.handlers.ready(undefined);
    expect(reloaded.transcript.reset).toBe(true);
    expect(reloaded.transcript.rows.map((row) => row.id)).toEqual(
      window.map((row) => row.id),
    );
    expect(reloaded.transcript.appends).toBeUndefined();
    store.updateMessage(window.at(-1)!.id, `${window.at(-1)!.text} ✅`);
    host.core.notify();
    await until(() => last().sequence > reloaded.transcript.sequence!);
    expect(last().appends).toEqual([{ id: window.at(-1)!.id, text: " ✅" }]);
  } finally {
    await done();
  }
});

test("a sender metadata change sends the full reply even when the text is unchanged", async () => {
  const { host, done, events } = await setup();
  try {
    const { store, conversation, main } = host.core;
    const sender = { id: main.id, name: "Agent", engine: "codex" } as const;
    const replyText = "Resposta completa 🧑‍💻";
    const replyId = store.addMessage(conversation.id, main.id, {
      role: "assistant",
      content: replyText,
      engine: sender.engine,
      sender,
    });
    const initial = await host.handlers.ready(undefined);
    const updatedSender = { ...sender, reply: { completed: true } };
    store.db.query("UPDATE messages SET sender=? WHERE id=?").run(JSON.stringify(updatedSender), replyId);
    store.updateMessage(replyId, replyText);
    host.core.notify();
    const latestTranscript = () => events.findLast((event) => event.name === "transcript")?.payload;
    await until(() => latestTranscript()?.sequence > initial.transcript.sequence!);
    expect(latestTranscript()).toMatchObject({
      sequence: initial.transcript.sequence! + 1,
      reset: false,
      rows: [{ id: replyId, text: replyText, sender: updatedSender }],
    });
    expect(latestTranscript().appends).toBeUndefined();
  } finally {
    await done();
  }
});

test("firstVisibleMessageId is the window's oldest row before 400 rows, and background writes leave it alone", async () => {
  const { host, done, events } = await setup();
  try {
    await host.handlers.ready(undefined);
    const store = host.core.store;
    const id = host.core.conversation.id;
    const actor = host.core.main.id;
    const transcripts = () =>
      events
        .filter((event) => event.name === "transcript")
        .map((event) => event.payload);
    const first = store.addMessage(id, actor, { role: "assistant", content: "first" });
    host.core.notify();
    await until(() =>
      transcripts().some((delta) =>
        delta.rows.some((row: { id: number }) => row.id === first),
      ),
    );
    const second = store.addMessage(id, actor, { role: "assistant", content: "second" });
    host.core.notify();
    await until(() =>
      transcripts().some((delta) =>
        delta.rows.some((row: { id: number }) => row.id === second),
      ),
    );
    const window = host.core.messages();
    expect(transcripts().at(-1)!.firstVisibleMessageId).toBe(window[0]!.id);
    let starts = 0;
    const start = store.transcriptStart.bind(store);
    store.transcriptStart = (...args) => (starts++, start(...args));
    const count = transcripts().length;
    store.addMessage(id, "call:x", { role: "assistant", content: "said on a call" });
    store.addMessage(
      "elsewhere",
      "principal:elsewhere",
      { role: "assistant", content: "other session" },
    );
    store.updateMessage(first, "edited first");
    host.core.notify();
    await until(() => transcripts().length > count);
    const delta = transcripts().at(-1)!;
    expect(delta.rows.map((row: { text: string }) => row.text)).toEqual([
      "edited first",
    ]);
    expect(delta.firstVisibleMessageId).toBe(window[0]!.id);
    expect(starts).toBe(0);
  } finally {
    await done();
  }
});

test("transcript resync, journal overflow, and session changes publish complete baselines", async () => {
  const { host, done, events } = await setup();
  try {
    const initial = await host.handlers.ready(undefined);
    const store = host.core.store;
    const conversationId = initial.snapshot.conversation.id;
    const actorId = host.core.main.id;
    const last = () => events.findLast((event) => event.name === "transcript")?.payload;
    store.addMessage(conversationId, "user", { role: "user", content: "pergunta" });
    const reply = store.addMessage(conversationId, actorId, { role: "assistant", content: "início" });
    await host.resyncTranscript();
    expect(last()).toMatchObject({ sequence: initial.transcript.sequence! + 1, reset: true });
    expect(last().rows).toEqual(host.core.messages());
    const resyncedSequence = last().sequence;
    const writesBeyondRetainedHistory = 4097;
    for (let write = 0; write < writesBeyondRetainedHistory; write++)
      store.updateMessage(reply, `início ${write}`);
    host.core.notify();
    await until(() => last().sequence > resyncedSequence);
    expect(last()).toMatchObject({ sequence: resyncedSequence + 1, reset: true });
    expect(last().rows).toEqual(host.core.messages());
    expect(last().appends).toBeUndefined();

    const finalSequence = last().sequence;
    await host.handlers.sessionNew(undefined);
    const newConversationId = host.core.conversation.id;
    expect(newConversationId).not.toBe(conversationId);
    expect(last()).toMatchObject({
      conversationId: newConversationId, sequence: finalSequence + 1, reset: true, rows: [],
    });
    await host.handlers.sessionOpen({ id: conversationId });
    expect(last()).toMatchObject({
      conversationId, sequence: finalSequence + 2, reset: true, rows: host.core.messages(),
    });
    expect(last().rows.at(-1)?.text).toBe(`início ${writesBeyondRetainedHistory - 1}`);
  } finally {
    await done();
  }
});

test("unrelated pushes do not read drafts; a whole snapshot reads the current draft once", async () => {
  const { host, done, events } = await setup();
  try {
    await host.handlers.ready(undefined);
    const store = host.core.store;
    const preference = store.preference.bind(store);
    const reads: string[] = [];
    store.preference = (key) => {
      if (/^(draft|attachments):/.test(key)) reads.push(key);
      return preference(key);
    };
    host.handlers.saveDraft({ text: "kept while streaming", attachments: [] });
    host.core.notice = "only a notice, no draft needed";
    host.core.notify();
    await until(
      () => events.at(-1)?.payload?.notice === "only a notice, no draft needed",
    );
    expect(reads).toEqual([]);
    const snapshot = (await host.handlers.ready(undefined)).snapshot;
    expect(wire(snapshot).draft.text).toBe("kept while streaming");
    expect(snapshot.draft.text).toBe("kept while streaming");
    expect(reads).toEqual([
      `draft:${host.core.conversation.id}`,
      `attachments:${host.core.conversation.id}`,
    ]);
  } finally {
    await done();
  }
});

test("An older plugin probe cannot overwrite a newer probe that finishes first", async () => {
  const { native, host, done, view } = await setup();
  try {
    await host.handlers.ready(undefined);
    await until(() => !!view().plugins[0]?.probe);
    const answer = (version: string): Probe => ({
      engine: "codex",
      available: true,
      version,
      auth: "",
    });
    const slow = deferred<Probe>();
    native.codex.probe = () => slow.promise;
    host.handlers.pluginsRefresh(undefined);
    native.codex.probe = async () => answer("newer");
    host.handlers.pluginsRefresh(undefined);
    await until(() => view().plugins[0]?.probe?.version === "newer");
    slow.resolve(answer("older"));
    await Bun.sleep(60);
    expect(view().plugins[0]!.probe!.version).toBe("newer");
  } finally {
    await done();
  }
});

test("Concurrent workspace switches run in order before the reloaded page becomes ready", async () => {
  const { f: harness, host, done } = await setup();
  try {
    const first = (await host.handlers.ready(undefined)).snapshot.conversation
      .id;
    let running = 0;
    let most = 0;
    const swap = (host as any).swap.bind(host);
    (host as any).swap = async (...input: unknown[]) => {
      most = Math.max(most, ++running);
      try {
        return await swap(...input);
      } finally {
        running--;
      }
    };
    await host.handlers.saveDraft({ text: "started", attachments: [] });
    for (let round = 0; round < 4; round++) {
      const outcomes = await Promise.allSettled([
        (async () => host.handlers.sessionNew(undefined))(),
        (async () =>
          round % 2
            ? host.handlers.workspaceOpen({ path: harness.repo })
            : host.handlers.sessionNew(undefined))(),
      ]);
      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
      expect(() => host.snapshot()).not.toThrow();
    }
    expect(most).toBe(1);
    const before = host.core.conversation.id;
    expect(before).not.toBe(first);
    await host.handlers.saveDraft({ text: "started", attachments: [] });
    const switching = host.handlers.sessionNew(undefined);
    const reloaded = await host.handlers.ready(undefined);
    expect(reloaded.snapshot.conversation.id).not.toBe(before);
    expect(reloaded.snapshot.conversation.id).toBe(host.core.conversation.id);
    expect(reloaded.transcript.reset).toBe(true);
    await switching;
    expect(
      (await host.handlers.sessions(undefined)).filter(
        (session) => session.current,
      ),
    ).toHaveLength(1);
  } finally {
    await done();
  }
});

test("only web links may leave the app, whether asked by the page or by a modified click", async () => {
  for (const url of ["https://codebun.dev/docs", "http://localhost:3000/"])
    expect(isExternalUrl(url)).toBe(true);
  for (const url of [
    "file:///etc/passwd",
    "views://mainview/index.html",
    "javascript:alert(1)",
    "data:text/html,<script>1</script>",
    "mailto:a@b.c",
    "vscode://file/tmp/x",
    " https://codebun.dev",
    "//codebun.dev",
    "",
    undefined,
    { url: "https://codebun.dev" },
  ])
    expect(isExternalUrl(url)).toBe(false);
  const { host, done } = await setup();
  try {
    expect(
      await rejection(() =>
        host.handlers.openExternal({ url: "file:///etc/passwd" }),
      ),
    ).toBe(t("host.invalidUrl"));
  } finally {
    await done();
  }
});

test("a pushed snapshot carries only the keys that changed, null for one that became absent, and a new conversation whole", async () => {
  const { native, host, events, view, done } = await setup();
  try {
    const first = await host.handlers.ready(undefined);
    const deltas = () =>
      events
        .filter((event) => event.name === "snapshot")
        .map((event) => wire(event.payload));
    events.length = 0;
    host.core.notify();
    await Bun.sleep(50);
    expect(deltas()).toEqual([]);

    host.handlers.setLimits({ maxActors: 5 });
    await until(() => deltas().length > 0);
    expect(deltas()).toEqual([
      { limits: { maxActors: 5, maxDepth: 2 }, revision: host.core.revision },
    ]);
    expect(view().tasks).toEqual(first.snapshot.tasks);

    const gate = deferred<void>();
    const open = native.claude.open.bind(native.claude);
    native.claude.open = async (options, sink) => {
      await gate.promise;
      return open(options, sink);
    };
    events.length = 0;
    await host.handlers.pluginConnect({ id: "claude" });
    await until(() =>
      deltas().some((delta) => delta.switchTarget?.engine === "claude"),
    );
    expect(view().switchTarget?.engine).toBe("claude");
    gate.resolve();
    await until(() => deltas().some((delta) => delta.switchTarget === null));
    expect("switchTarget" in view()).toBe(false);
    expect(view().conversation.engine).toBe("claude");
    await until(() => !host.core.switching);

    await host.handlers.saveDraft({ text: "kept for later", attachments: [] });
    events.length = 0;
    await host.handlers.sessionNew(undefined);
    await until(() => deltas().some((delta) => delta.conversation));
    const opened = deltas().find((delta) => delta.conversation)!;
    expect(opened.conversation.id).not.toBe(first.snapshot.conversation.id);
    expect(opened.draft).toEqual({ text: "", attachments: [] });
    expect(opened.principal.id).toBe(host.core.main.id);
    expect(opened.revision).toBeDefined();
    expect(
      events.find((event) => event.name === "transcript")?.payload,
    ).toMatchObject({
      conversationId: opened.conversation.id,
      reset: true,
    });
    events.length = 0;
    await host.handlers.sessionOpen({ id: first.snapshot.conversation.id });
    await until(() => deltas().some((delta) => delta.conversation));
    expect(deltas().find((delta) => delta.conversation)!.draft.text).toBe(
      "kept for later",
    );
  } finally {
    await done();
  }
});

test("what an agent is doing now travels in its own snapshot key, without the tasks, and leaves with the turn", async () => {
  const { native, host, events, view, done } = await setup();
  try {
    const first = await host.handlers.ready(undefined);
    expect(first.snapshot.activity).toEqual({});
    native.claude.hold = true;
    await host.handlers.pluginConnect({ id: "claude" });
    await until(
      () => host.core.main.engine === "claude" && !host.core.switching,
    );
    await host.handlers.submit({ text: "work" });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    await until(() => view().principal.busy);
    events.length = 0;
    native.claude.sessions.at(-1)!.sink.emit({
      type: "tool",
      id: "t1",
      title: "Bash",
      state: "running",
      kind: "run",
      target: "bun test",
    });
    await until(() => !!view().activity[host.core.main.id]);
    expect(view().activity[host.core.main.id]).toMatchObject({
      title: "Bash",
      kind: "run",
      target: "bun test",
      state: "running",
      at: expect.any(Number),
    });
    const delta = events.findLast(
      (event) => event.name === "snapshot",
    )!.payload;
    expect(Object.keys(delta).sort()).toEqual(["activity", "revision"]);
    await host.handlers.stopSessionWork(undefined);
    await until(() => !view().principal.busy);
    expect(view().activity).toEqual({});
  } finally {
    await done();
  }
});

test("Task deltas coalesce repeated saves and preserve the identity of unchanged tasks", async () => {
  const { host, view, last, done } = await setup({ quiet: true });
  try {
    const conversationId = host.core.conversation.id;
    const save = (id: string, taskOutput: string) =>
      (host.core as any).saveTask({
        id,
        conversationId,
        result: taskOutput,
        parentId: host.core.main.id,
        engine: "claude",
        rootId: host.core.conversation.workspace.activeRootId,
        prompt: "Work",
        depth: 1,
        state: "completed",
        editing: false,
        generation: 0,
        createdAt: new Date().toISOString(),
      });
    for (const id of ["one", "two", "three"]) save(id, id);
    await host.handlers.ready(undefined);
    const untouched = view().tasks[2];

    save("one", "intermediate");
    save("two", "revised");
    save("one", "final");
    await until(() => view().tasks.at(-1)?.result === "final");
    expect(last("snapshot")?.tasks).toBeUndefined();
    expect(
      last("snapshot")?.taskUpdates?.map(({ id, result: taskOutput }) => [
        id,
        taskOutput,
      ]),
    ).toEqual([
      ["two", "revised"],
      ["one", "final"],
    ]);
    expect(view().tasks[0]).toBe(untouched);
    expect(view().tasks.map((task) => task.id)).toEqual(
      host.core.store.tasks(conversationId).map((task) => task.id),
    );

    await host.handlers.sessionNew(undefined);
    expect(last("snapshot")?.tasks).toEqual([]);
    expect(view().tasks).toEqual([]);
    await host.handlers.sessionOpen({ id: conversationId });
    expect(view().tasks.map((task) => task.id)).toEqual([
      "three",
      "two",
      "one",
    ]);
  } finally {
    await done();
  }
});

test("a burst of terminal output arrives as a few ordered messages, and an attach replays exactly what was sent", async () => {
  const shell = process.env.SHELL;
  process.env.SHELL = "/bin/sh";
  const { host, events, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const { id } = await host.handlers.terminalOpen({ cols: 100, rows: 30 });
    const chunks = () =>
      events
        .filter(
          (event) => event.name === "terminalData" && event.payload.id === id,
        )
        .map((event) => event.payload.outputText as string);
    await until(() => chunks().length > 0);
    await Bun.sleep(50);
    const before = chunks().length;
    const started = performance.now();
    await host.handlers.terminalWrite({
      id,
      inputText: "seq 1 20000; echo burst-$((40+2))\r",
    });
    while (!chunks().join("").includes("burst-42")) {
      if (performance.now() - started > 5000)
        throw new Error("The burst did not finish");
      expect(host.handlers.terminalAttach({ id })).toBe(chunks().join(""));
      await Bun.sleep(5);
    }
    const elapsed = performance.now() - started;
    await Bun.sleep(40);
    const streamed = chunks().join("");
    expect(host.handlers.terminalAttach({ id })).toBe(streamed);
    expect(streamed.match(/^\d+\r$/gm)!.map(Number)).toEqual(
      Array.from({ length: 20000 }, (_, index) => index + 1),
    );
    expect(chunks().length - before).toBeLessThanOrEqual(
      Math.ceil(elapsed / 5) + Math.ceil(elapsed / 16) + 3,
    );
  } finally {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
    await done();
  }
});

test("a slash command that fails gives its text back; one that opens a menu does not", async () => {
  const { host, last, toasts, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    await host.handlers.saveDraft({
      text: "/agent the one I always forget",
      attachments: [],
    });
    await host.handlers.submit({ text: "/agent the one I always forget" });
    await until(() => !!last("restoreDraft") && toasts().length > 0);
    expect(last("restoreDraft")).toEqual({
      text: "/agent the one I always forget",
      attachments: [],
    });
    expect(toasts()).toEqual([{ kind: "error", text: t("cmd.chooseEngine") }]);

    await host.handlers.submit({ text: "/sessions" });
    await until(() => !!last("modal"));
    await Bun.sleep(30);
    expect(toasts()).toHaveLength(1);
    expect(last("restoreDraft")!.text).toBe("/agent the one I always forget");
  } finally {
    await done();
  }
});

test("queueRemove says whether the message was still queued", async () => {
  const { native, host, view, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    native.claude.hold = true;
    await host.handlers.pluginConnect({ id: "claude" });
    await until(
      () => host.core.main.engine === "claude" && !host.core.switching,
    );
    await host.handlers.submit({ text: "first" });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    await host.handlers.submit({ text: "second" });
    await until(() => view().queue.length === 1);
    const { id } = view().queue[0]!;
    expect(await host.handlers.queueRemove({ id })).toBe(true);
    expect(await host.handlers.queueRemove({ id })).toBe(false);
    await until(() => view().queue.length === 0);
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("A parked session can become current when all background slots are occupied", async () => {
  const { native, host, view, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    native.claude.hold = true;
    await host.handlers.pluginConnect({ id: "claude" });
    await until(
      () => host.core.main.engine === "claude" && !host.core.switching,
    );
    const working = async () => {
      const turns = native.claude.sessions.filter(
        (session) => session.wait,
      ).length;
      await host.handlers.submit({ text: "long work" });
      await until(
        () =>
          native.claude.sessions.filter((session) => session.wait).length >
          turns,
      );
    };
    const parked: string[] = [];
    for (let i = 0; i < maxBackground; i++) {
      await working();
      parked.push(host.core.conversation.id);
      await host.handlers.sessionNew(undefined);
      await until(() => view().background.length === i + 1);
    }
    await working();
    const open = host.core.conversation.id;
    expect(await rejection(() => host.handlers.sessionNew(undefined))).toBe(
      t("host.backgroundFull", { count: maxBackground }),
    );
    await host.handlers.sessionOpen({ id: parked[0]! });
    await until(() => view().conversation.id === parked[0]);
    await host.handlers.sessionOpen({ id: open });
    await until(() => view().conversation.id === open);
    expect(view().background).toHaveLength(maxBackground);
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("the mode picker works without a native connection and publishes each saved selection", async () => {
  const { native, host, view, toasts, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const adapter = native[host.core.conversation.engine as keyof typeof native];
    adapter.failOpen = true;
    for (const mode of ["goal", "plan", "auto"] as const) {
      await host.handlers.configure({ mode });
      await until(() => view().conversation.mode === mode && !view().switching);
      expect(
        host.core.store.conversation(host.core.conversation.id)?.mode,
      ).toBe(mode);
      expect(adapter.sessions).toHaveLength(0);
      expect(toasts()).toEqual([]);
    }
    adapter.failOpen = false;
    await host.handlers.pluginConnect({ id: adapter.id });
    await host.handlers.submit({ text: "Use the selected mode" });
    expect(toasts()).toEqual([]);
    await until(() => adapter.sessions.at(-1)?.prompts.length === 1);
    expect(adapter.sessions.at(-1)!.options.mode).toBe("auto");
  } finally {
    await done();
  }
});

test("settings picked while the principal is connecting are kept and applied together; only messages wait", async () => {
  const { native, host, view, toasts, last, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const gate = deferred<void>();
    const open = native.claude.open.bind(native.claude);
    let opened = 0;
    native.claude.open = async (options, sink) => {
      if (!opened++) await gate.promise;
      return open(options, sink);
    };
    await host.handlers.pluginConnect({ id: "claude" });
    await until(() => host.core.switchTarget?.engine === "claude");

    await host.handlers.configure({ mode: "plan" });
    await host.handlers.configure({ mode: "goal" });
    await until(() => view().switchTarget?.mode === "goal");
    expect(view().switching).toBe(true);
    expect(view().switchTarget?.engine).toBe("claude");
    expect(toasts()).toEqual([]);

    await host.handlers.submit({ text: "too early" });
    expect(toasts().at(-1)).toEqual({
      kind: "error",
      text: t("core.waitSwitch"),
    });
    expect(last("restoreDraft")).toEqual({
      text: "too early",
      attachments: [],
    });

    gate.resolve();
    await until(() => !view().switching);
    expect(view().conversation.engine).toBe("claude");
    expect(view().conversation.mode).toBe("goal");
    expect(opened).toBe(1);
    expect("switchTarget" in view()).toBe(false);

    await host.handlers.configure({ effort: "impossible" });
    await until(() => toasts().at(-1)?.text === t("core.effortUnsupported"));
    await until(() => !view().switching);
    expect(view().conversation.effort).toBeUndefined();
  } finally {
    await done();
  }
});

test("configure keeps the requested model and effort when selecting another agent", async () => {
  const { native, host, view, done } = await connected(await setup());
  try {
    const open = native.codex.open.bind(native.codex);
    native.codex.open = async (options, sink) => {
      const session = await open(options, sink);
      session.capabilities.modelOptions = [
        { id: "default", name: "Default", efforts: [], isDefault: true },
        { id: "chosen", name: "Chosen", efforts: ["high"] },
      ];
      session.capabilities.selectedModel = options.model ?? "default";
      return session;
    };
    await host.handlers.pluginConnect({ id: "codex" });
    await host.handlers.configure({
      engine: "codex",
      model: "chosen",
      effort: "high",
    });
    await until(
      () => view().conversation.model === "chosen" && !view().switching,
    );
    expect(native.codex.sessions.at(-1)!.options).toMatchObject({
      model: "chosen",
      effort: "high",
    });
    await host.handlers.configure({ engine: "claude" });
    await until(
      () => view().conversation.engine === "claude" && !view().switching,
    );
    await host.handlers.configure({ engine: "codex" });
    await until(
      () => view().conversation.engine === "codex" && !view().switching,
    );
    expect(native.codex.sessions.at(-1)!.options).toMatchObject({
      model: "chosen",
      effort: "high",
    });
  } finally {
    await done();
  }
});

test("a session that is working stays alive behind a new one, and is the same session when reopened", async () => {
  const { native, host, view, toasts, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    native.claude.hold = true;
    await host.handlers.pluginConnect({ id: "claude" });
    await until(
      () => host.core.main.engine === "claude" && !host.core.switching,
    );
    const first = host.core;
    const id = first.conversation.id;
    await host.handlers.submit({ text: "long work" });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    const turn = native.claude.sessions.at(-1)!;

    await host.handlers.sessionNew(undefined);
    await until(() => view().conversation.id !== id);
    expect(turn.wait).toBeDefined();
    expect(first.main.busy).toBeDefined();
    expect(host.core).not.toBe(first);
    expect(view().background).toMatchObject([
      { id, engine: "claude", waiting: false },
    ]);
    const listed = (await host.handlers.sessions(undefined)).find(
      (session) => session.id === id,
    )!;
    expect(listed).toMatchObject({
      running: true,
      heldElsewhere: false,
      current: false,
    });
    expect(
      await rejection(() => host.handlers.pluginDisconnect({ id: "claude" })),
    ).toBe(t("host.pluginWorking", { name: "Claude Code" }));

    await host.handlers.sessionOpen({ id });
    await until(() => view().conversation.id === id);
    expect(host.core).toBe(first);
    expect(view().background).toEqual([]);
    expect(view().principal.busy).toBe(true);

    await host.handlers.sessionNew(undefined);
    await until(() => view().background.length === 1);
    turn.wait!.resolve({ text: "done", status: "completed" });
    await until(() => view().background.length === 0, 5000);
    expect(toasts().at(-1)).toEqual({
      kind: "info",
      text: t("host.backgroundDone", { title: first.conversation.title }),
    });
    const after = (await host.handlers.sessions(undefined)).find(
      (session) => session.id === id,
    )!;
    expect(after.running).toBeUndefined();
    expect(after).toMatchObject({
      state: "finished",
      unseen: true,
      finishedAt: expect.any(String),
    });
    await until(() => first.closing);
    await host.handlers.sessionOpen({ id });
    await until(() => view().conversation.id === id);
    const seen = (await host.handlers.sessions(undefined)).find(
      (session) => session.id === id,
    )!;
    expect(seen).toMatchObject({ state: "finished", current: true });
    expect(seen.unseen).toBeUndefined();
    expect(host.core).not.toBe(first);
    expect(
      host.core.messages().some((row) => row.text.includes("long work")),
    ).toBe(true);
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("sessions reports idle, running, waiting and finished states for the current conversation too", async () => {
  const { native, host, view, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    native.claude.hold = true;
    await host.handlers.pluginConnect({ id: "claude" });
    await until(
      () => host.core.main.engine === "claude" && !host.core.switching,
    );
    const id = host.core.conversation.id;
    expect(view().sessionState).toBe("idle");
    expect(
      (await host.handlers.sessions(undefined)).find(
        (session) => session.id === id,
      ),
    ).toMatchObject({
      id,
      current: true,
      state: "idle",
    });

    await host.handlers.submit({ text: "current turn" });
    await until(
      () => !!native.claude.sessions.at(-1)?.wait && view().principal.busy,
    );
    expect(view().sessionState).toBe("running");
    expect(
      (await host.handlers.sessions(undefined)).find(
        (session) => session.id === id,
      ),
    ).toMatchObject({
      id,
      current: true,
      running: true,
      state: "running",
      startedAt: expect.any(String),
    });

    const permission = {
      id: "perm-1",
      actorId: host.core.main.id,
      title: "Bash",
      detail: "bun test",
    };
    host.core.permissions = [permission];
    expect(
      (await host.handlers.sessions(undefined)).find(
        (session) => session.id === id,
      ),
    ).toMatchObject({
      id,
      current: true,
      running: true,
      waiting: true,
      state: "waiting",
    });
    host.core.permissions = [];

    native.claude.sessions
      .at(-1)!
      .wait!.resolve({ text: "finished reply", status: "completed" });
    await until(() => !view().principal.busy);
    const completed = (await host.handlers.sessions(undefined)).find(
      (session) => session.id === id,
    )!;
    expect(completed).toMatchObject({
      id,
      current: true,
      state: "finished",
      finishedAt: expect.any(String),
    });
    expect(completed.running).toBeUndefined();
    expect(completed.unseen).toBeUndefined();
    expect(view().sessionState).toBe(completed.state);
    await host.handlers.submit({ text: "next turn" });
    await until(() => view().principal.busy);
    expect(view().sessionState).toBe("running");
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("answering a question after the turn ends leaves the session timer stopped", async () => {
  const { native, host, view, done } = await connected(await setup());
  try {
    native.claude.hold = true;
    await host.handlers.submit({ text: "Ask about the calendar" });
    await until(() => !!native.claude.sessions.at(-1)?.wait && view().principal.busy);
    const question = host.core.askUser(host.core.main.id, {
      questions: [{ question: "Which color?" }],
    });
    await until(() => view().permissions.length === 1);
    const permission = view().permissions[0]!;
    native.claude.sessions.at(-1)!.wait!.resolve({ text: "Done", status: "completed" });
    await until(() => !view().principal.busy);

    await host.handlers.answerPermission({
      id: permission.id,
      answer: { allow: true, answers: { "Which color?": "Green" } },
    });
    expect(await question).toMatchObject({ answered: true });
    await until(() => view().permissions.length === 0);
    const current = (await host.handlers.sessions(undefined)).find((session) => session.current);
    expect(view().principal.state).toBe("idle");
    expect(current?.state).toBe("finished");
    expect(view().sessionState).toBe(current?.state);
    expect(current?.running).toBeUndefined();
    expect(current?.startedAt).toBeUndefined();
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("only the last answer resumes a waiting turn and idle questions do not start a turn", async () => {
  const { native, host, view, done } = await connected(await setup());
  const ask = (question: string) => host.core.askUser(host.core.main.id, {
    questions: [{ question }],
  });
  const dismissQuestion = () => host.handlers.answerPermission({
    id: host.core.permissions[0]!.id,
    answer: { allow: false },
  });
  try {
    const idleQuestion = ask("Which calendar?");
    await dismissQuestion();
    expect(await idleQuestion).toMatchObject({ answered: false });
    expect(host.core.main.state).toBe("idle");

    native.claude.hold = true;
    await host.handlers.submit({ text: "Update the calendar" });
    await until(() => !!native.claude.sessions.at(-1)?.wait && view().principal.busy);
    const first = ask("Which day?");
    const second = ask("Which time?");
    await dismissQuestion();
    await first;
    expect(host.core.main.state).toBe("waiting");
    await dismissQuestion();
    await second;
    expect(host.core.main.state).toBe("running");
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("an idle session is closed when another opens; quitting closes the ones in the background too", async () => {
  const { native, host, view, done } = await setup();
  let finished = false;
  try {
    await host.handlers.ready(undefined);
    native.claude.hold = true;
    await host.handlers.pluginConnect({ id: "claude" });
    await until(
      () => host.core.main.engine === "claude" && !host.core.switching,
    );
    const idle = host.core;
    await host.handlers.sessionNew(undefined);
    await until(() => view().conversation.id !== idle.conversation.id);
    expect(view().background).toEqual([]);
    expect((idle as any).closing).toBe(true);

    const busy = host.core;
    await host.handlers.submit({ text: "work" });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    await host.handlers.sessionNew(undefined);
    await until(() => view().background.length === 1);
    finished = true;
    await done();
    expect((busy as any).closing).toBe(true);
    expect(busy.main.busy).toBeUndefined();
  } finally {
    if (!finished) await done();
  }
});

test("a file chosen in the file dialog can be read and saved although it is outside the workspace", async () => {
  const { f: harness, host, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const outside = join(harness.directory, "notes.md");
    await writeFile(outside, "outside\n");
    expect(
      await rejection(() => host.handlers.fileRead({ path: outside })),
    ).toBe(t("composer.invalidPath"));
    expect(await host.handlers.filePick(undefined)).toEqual([]);
    picked = [outside];
    expect(await host.handlers.filePick(undefined)).toEqual([outside]);
    expect(
      await host.handlers.fileRead({ path: outside, metadataOnly: true }),
    ).toMatchObject({
      size: 8,
      text: "",
      truncated: true,
    });
    const preview = await host.handlers.fileRead({ path: outside });
    expect(preview.text).toBe("outside\n");
    await host.handlers.fileSave({
      path: outside,
      text: "edited\n",
      expectedMtimeMs: preview.mtimeMs,
    });
    expect(await Bun.file(outside).text()).toBe("edited\n");
    await writeFile(join(harness.directory, "other.md"), "x");
    expect(
      await rejection(() =>
        host.handlers.fileRead({ path: join(harness.directory, "other.md") }),
      ),
    ).toBe(t("composer.invalidPath"));
    await host.handlers.sessionNew(undefined);
    expect((await host.handlers.fileRead({ path: outside })).text).toBe(
      "edited\n",
    );
  } finally {
    await done();
  }
});

test("adding a workspace folder keeps the conversation and makes its files mentionable in this and later sessions", async () => {
  const { f: harness, host, native, done } = await connected(await setup({ quiet: true }));
  try {
    const { id: conversationId, workspace } = host.core.conversation;
    const sibling = join(harness.directory, "sibling");
    const sharedFile = join(sibling, "shared.md");
    await mkdir(sibling);
    await writeFile(sharedFile, "context");
    await host.handlers.submit({ text: "first turn" });
    await until(() => !host.core.main.busy && native.claude.sessions.length > 0);
    expect(await host.handlers.projectFolderAdd(undefined)).toBe(false);
    picked = [sibling];
    expect(await host.handlers.projectFolderAdd(undefined)).toBe(true);
    expect(await host.handlers.projectFolderAdd(undefined)).toBe(false);
    expect(host.core.conversation.id).toBe(conversationId);
    expect(host.core.conversation.workspace.activeRootId).toBe(workspace.activeRootId);
    expect((await host.handlers.fileSearch({ folders: true, query: "" })).slice(0, 2)).toEqual([
      `${harness.repo}/`, `${sibling}/`,
    ]);
    expect(await host.handlers.fileSearch({ folders: true, query: "sibling/shared.md" })).toEqual([sharedFile]);
    expect(await host.handlers.fileAttach({ paths: [sharedFile] })).toMatchObject([{ kind: "text", name: "shared.md", text: expect.stringContaining(sharedFile) }]);
    await host.handlers.submit({ text: "second turn" });
    await until(() => !host.core.main.busy && native.claude.sessions.length === 2);
    expect(native.claude.sessions[1]!.options.roots).toEqual([harness.repo, sibling]);
    await host.handlers.sessionNew(undefined);
    expect(host.core.conversation.id).not.toBe(conversationId);
    expect(host.core.conversation.workspace.folders.map((folder) => folder.path)).toEqual([harness.repo, sibling]);
    await host.handlers.sessionOpen({ id: conversationId });
    expect(await host.handlers.fileSearch({ folders: true, query: "shared.md" })).toContain(sharedFile);
  } finally {
    await done();
  }
});

test("additional folders belong to the opened workspace and preserve its manifest", async () => {
  const { f: harness, host, done } = await setup({ quiet: true });
  try {
    const manifest = join(harness.directory, "team.code-workspace");
    const manifestText = '{ "folders": [{ "name": "App", "path": "repo" },], }';
    const sibling = join(harness.directory, "library");
    const alias = join(harness.directory, "linked-library");
    await mkdir(sibling);
    await writeFile(manifest, manifestText);
    await symlink(sibling, alias);
    await host.handlers.workspaceOpen({ path: manifest });
    picked = [alias];
    expect(await host.handlers.projectFolderAdd(undefined)).toBe(true);
    picked = [sibling];
    expect(await host.handlers.projectFolderAdd(undefined)).toBe(false);
    await host.handlers.workspaceOpen({ path: harness.repo });
    expect(host.core.conversation.workspace.folders).toHaveLength(1);
    expect(await host.handlers.fileSearch({ query: "library", folders: true })).toEqual([]);
    await host.handlers.workspaceOpen({ path: manifest });
    expect(host.core.conversation.workspace.folders.map((folder) => folder.name)).toEqual(["App", "library"]);
    expect(await Bun.file(manifest).text()).toBe(manifestText);
  } finally {
    await done();
  }
});

test("a workspace file is imported once: later edits and its deletion do not change the project", async () => {
  const { f: harness, host, done } = await setup({ quiet: true });
  try {
    const manifest = join(harness.directory, "team.code-workspace");
    const library = join(harness.directory, "library");
    const tools = join(harness.directory, "tools");
    await mkdir(library);
    await mkdir(tools);
    await writeFile(manifest, '{ "folders": [{ "name": "App", "path": "repo" }, { "path": "library" }] }');
    await host.handlers.workspaceOpen({ path: manifest });
    const projectId = host.core.conversation.workspace.id;
    await writeFile(manifest, '{ "folders": [{ "path": "tools" }] }');
    await host.handlers.workspaceOpen({ path: harness.repo });
    await host.handlers.workspaceOpen({ path: manifest });
    expect(host.core.conversation.workspace.folders.map((folder) => folder.name)).toEqual(["App", "library"]);
    await rm(manifest);
    await host.handlers.workspaceOpen({ path: harness.repo });
    await host.handlers.workspaceOpen({ path: manifest });
    expect(host.core.conversation.workspace.id).toBe(projectId);
    expect(host.core.conversation.workspace.folders.map((folder) => folder.path)).toEqual([harness.repo, library]);
    expect(await host.handlers.projectFolders({ path: manifest })).toMatchObject([
      { name: "App", primary: false, removable: true },
      { name: "library", primary: false, removable: true },
    ]);
    const pipe = join(harness.directory, "pipe.code-workspace");
    await Bun.spawn(["mkfifo", pipe]).exited;
    await expect(loadWorkspace(pipe)).rejects.toThrow();
  } finally {
    await done();
  }
});

test("opening a folder covered by a workspace file opens that folder alone", async () => {
  const { f: harness, host, done } = await setup({ quiet: true });
  try {
    const library = join(harness.directory, "library");
    await mkdir(library);
    await writeFile(join(harness.directory, "team.code-workspace"), '{ "folders": [{ "path": "repo" }, { "path": "library" }] }');
    picked = [library];
    expect(await host.handlers.workspacePick(undefined)).toBe(true);
    expect(host.core.conversation.workspace.source).toBeUndefined();
    expect(host.core.conversation.workspace.folders.map((folder) => folder.path)).toEqual([library]);
  } finally {
    await done();
  }
});

test("running a test uses the file project for detection and execution without switching projects", async () => {
  const { f: harness, host, done } = await setup({ quiet: true });
  try {
    const library = join(harness.directory, "library");
    await mkdir(library);
    picked = [library];
    expect(await host.handlers.projectFolderAdd(undefined)).toBe(true);
    const [mainFolder, libraryFolder] = await host.handlers.projectFolders(undefined);
    const file = "login.test.ts";
    await writeFile(join(harness.repo, "package.json"), JSON.stringify({
      packageManager: "bun@1.4.3", scripts: { test: "bun test" },
    }));
    await writeFile(join(library, "bunfig.toml"), "[test]\n");
    for (const [folder, expected] of [[library, 2], [harness.repo, 1]] as const) {
      await writeFile(join(folder, file), `import { test, expect } from "bun:test";
test("login", () => expect(1).toBe(${expected}));`);
    }
    const runLogin = (rootId: string) => host.handlers.plugin({
      id: "tests", name: "run", input: { mode: "single", rootId, file, testName: "login" },
    });
    expect(await runLogin(libraryFolder!.id)).toMatchObject({
      detected: { command: ["bun", "test"] },
      result: { code: 1, cases: [{ status: "failed" }] },
    });
    expect(host.core.conversation.workspace.activeRootId).toBe(mainFolder!.id);
    expect(await runLogin(mainFolder!.id)).toMatchObject({
      detected: { command: ["bun", "run", "test"] },
      result: { code: 0, cases: [{ status: "passed" }] },
    });
    await expect(Promise.resolve().then(() => runLogin("removed"))).rejects.toThrow();
  } finally {
    await done();
  }
});

test("removing a project folder keeps the main folder, the last folder and a folder a session works in", async () => {
  const { f: harness, host, native, done } = await connected(await setup({ quiet: true }));
  try {
    const library = join(harness.directory, "library");
    const nested = join(library, "docs");
    await mkdir(nested, { recursive: true });
    picked = [library];
    expect(await host.handlers.projectFolderAdd(undefined)).toBe(true);
    picked = [nested];
    expect(await rejection(() => host.handlers.projectFolderAdd(undefined))).toBe(
      t("core.folderOverlapsProject", { folder: nested, other: library }),
    );
    picked = [harness.directory];
    expect(await rejection(() => host.handlers.projectFolderAdd(undefined))).toBe(
      t("core.folderOverlapsProject", { folder: harness.directory, other: harness.repo }),
    );
    const [mainFolder, libraryFolder] = await host.handlers.projectFolders(undefined);
    expect(mainFolder).toMatchObject({ path: harness.repo, primary: true, removable: false });
    expect(libraryFolder).toMatchObject({ path: library, primary: false, removable: true });
    expect(await rejection(() => host.handlers.projectFolderRemove({ id: mainFolder!.id }))).toBe(t("core.folderRequired"));
    await host.handlers.rootSelect({ id: libraryFolder!.id });
    await until(() => host.core.conversation.workspace.activeRootId === libraryFolder!.id);
    await host.handlers.submit({ text: "work in the library" });
    await until(() => !host.core.main.busy && native.claude.sessions.length > 0);
    expect(await rejection(() => host.handlers.projectFolderRemove({ id: libraryFolder!.id }))).toBe(
      t("core.folderInUse", { folder: "library" }),
    );
    await host.handlers.sessionNew(undefined);
    await host.handlers.projectFolderRemove({ id: libraryFolder!.id });
    expect(host.core.conversation.workspace.folders.map((folder) => folder.path)).toEqual([harness.repo]);
    expect(host.core.conversation.workspace.activeRootId).toBe(mainFolder!.id);
    await host.handlers.sessionNew(undefined);
    expect(host.core.conversation.workspace.folders.map((folder) => folder.path)).toEqual([harness.repo]);
    expect(await host.handlers.projectFolders(undefined)).toHaveLength(1);
  } finally {
    await done();
  }
});

test("chat mentions find workspace roots, empty folders and nested files by their paths", async () => {
  const { f: harness, host, done } = await setup({ quiet: true });
  try {
    const service = join(harness.directory, "api");
    const empty = join(service, "src", "pasta vazia");
    const serviceFile = join(service, "src", "a", "b", "c", "d", "e", "configuração.ts");
    const webFile = join(harness.repo, "src", "configuração.ts");
    const webEmpty = join(harness.repo, "src", "nested", "empty-notes");
    const ignored = join(harness.repo, "ignored", "hidden.ts");
    for (const directory of [empty, dirname(serviceFile), webEmpty, dirname(ignored)]) {
      await mkdir(directory, { recursive: true });
    }
    await writeFile(join(harness.repo, ".gitignore"), "ignored/\n");
    await Promise.all([serviceFile, webFile, ignored].map((path) => writeFile(path, "export {};\n")));
    const manifest = join(harness.directory, "team.code-workspace");
    await writeFile(manifest, JSON.stringify({ folders: [
      { path: "repo", name: "Web" },
      { path: "api", name: "Service" },
      { path: "missing", name: "Offline" },
    ] }));
    await host.handlers.workspaceOpen({ path: manifest });

    const findMentions = (query: string) => host.handlers.fileSearch({ query, folders: true });
    expect((await findMentions("service"))[0]).toBe(`${service}/`);
    expect(await findMentions("offline")).toEqual([]);
    expect(await findMentions("pasta vazia/")).toEqual([`${empty}/`]);
    expect(await findMentions("empty-notes")).toEqual([`${webEmpty}/`]);
    expect(await findMentions("ignored")).toEqual([]);
    expect(await findMentions("configuração.ts")).toEqual([webFile, serviceFile]);
    expect(await findMentions("Service/src/a/b/c/d/e/configuração.ts")).toEqual([serviceFile]);
    expect(await findMentions("./src/configuração.ts")).toEqual([webFile]);
    expect(await findMentions(serviceFile)).toEqual([serviceFile]);
    expect(await host.handlers.fileAttach({ paths: [`${empty}/`, serviceFile] })).toMatchObject([
      { kind: "file", name: "pasta vazia/", path: empty },
      { kind: "file", name: "configuração.ts", path: serviceFile },
    ]);
  } finally {
    await done();
  }
});

test("workspace files open all named roots through direct, folder and file pickers, and keep their file in recents", async () => {
  const { f: harness, host, native, done } = await setup({ quiet: true });
  try {
    const api = join(harness.directory, "api");
    await mkdir(api);
    await run(["git", "init", "-q", api]);
    await writeFile(join(api, "endpoint.txt"), "api needle\n");
    const file = join(harness.directory, "team.code-workspace");
    const original =
      '// kept verbatim\n{"folders":[{"path":"repo","name":"Web"},{"path":"api","name":"Service"},{"path":"missing","name":"Offline"},],}';
    await writeFile(file, original);
    await host.handlers.workspaceOpen({ path: file });
    const workspace = host.core.conversation.workspace;
    expect(workspace.source).toBe(file);
    expect(workspace.name).toBe("team");
    expect(
      workspace.folders.map(({ name, path, available }) => ({
        name,
        path,
        available,
      })),
    ).toEqual([
      { name: "Web", path: harness.repo, available: true },
      { name: "Service", path: api, available: true },
      {
        name: "Offline",
        path: join(harness.directory, "missing"),
        available: false,
      },
    ]);
    const service = workspace.folders[1]!;
    expect(workspace.activeRootId).not.toBe(service.id);
    expect(
      await host.handlers.plugin({
        id: "files",
        name: "fileSearch",
        input: { query: "endpoint" },
      }),
    ).toEqual([join(api, "endpoint.txt")]);
    await expect(
      host.handlers.plugin({ id: "files", name: "toString", input: undefined }),
    ).rejects.toThrow();
    expect(await host.handlers.searchText({ query: "needle" })).toMatchObject([
      { path: join(api, "endpoint.txt"), text: "api needle" },
    ]);
    host.handlers.rootSelect({ id: service.id });
    await until(
      () => host.core.conversation.workspace.activeRootId === service.id,
    );
    expect(native.codex.sessions).toHaveLength(0);
    expect(
      await host.handlers.fileSearch({ query: "endpoint", rootId: service.id }),
    ).toEqual(["endpoint.txt"]);
    expect(
      await host.handlers.searchText({ query: "needle", rootId: service.id }),
    ).toMatchObject([{ path: "endpoint.txt", text: "api needle" }]);
    expect(
      (await repositoryStatus(host, api))?.marks[join(api, "endpoint.txt")],
    ).toBe("U");
    host.core.conversation.workspace = {
      ...host.core.conversation.workspace,
      activeRootId: workspace.folders[2]!.id,
    };
    try {
      expect(
        (await repositoryStatus(host, api))?.marks[join(api, "endpoint.txt")],
      ).toBe("U");
      expect(
        await repositoryRanges(host, join(harness.repo, "main.txt")),
      ).toEqual([]);
    } finally {
      host.core.conversation.workspace = {
        ...host.core.conversation.workspace,
        activeRootId: service.id,
      };
    }
    const terminal = await host.handlers.terminalOpen({ cols: 80, rows: 24 });
    host.handlers.terminalWrite({ id: terminal.id, inputText: "pwd\r" });
    await until(() =>
      (host.handlers.terminalAttach({ id: terminal.id }) as string).includes(
        api,
      ),
    );
    host.handlers.terminalClose({ id: terminal.id });
    expect((await host.handlers.workspaces(undefined))[0]).toBe(file);
    await host.handlers.workspaceOpen({ path: harness.repo });
    picked = [file];
    expect(await host.handlers.workspacePick(undefined)).toBe(true);
    expect(host.core.conversation.workspace.folders).toHaveLength(3);
    await host.handlers.workspaceOpen({ path: harness.repo });
    expect(host.core.conversation.workspace.folders).toHaveLength(1);
    picked = [harness.repo];
    expect(await host.handlers.workspacePick(undefined)).toBe(true);
    expect(host.core.conversation.workspace.source).toBeUndefined();
    picked = [file];
    expect(await host.handlers.filePick(undefined)).toEqual([file]);
    expect(host.core.conversation.workspace.source).toBeUndefined();
    expect(await host.handlers.filePick({ openWorkspace: true })).toEqual([]);
    expect(host.core.conversation.workspace.source).toBe(file);
    expect(await Bun.file(file).text()).toBe(original);
    expect(host.core.store.preference("desktop:last-workspace")).toBe(file);
    expect(JSON.parse(host.core.store.preference("desktop:recent-workspaces")!)[0]).toBe(
      file,
    );
  } finally {
    await done();
  }
});

test("a terminal without a project starts at the filesystem root and leaves the session directory unchanged", async () => {
  const { host, done } = await setup();
  const shell = process.env.SHELL;
  try {
    process.env.SHELL = "/bin/sh";
    await host.handlers.ready(undefined);
    await host.handlers.sessionNew({ path: MACHINE_WORKSPACE_SOURCE });
    const sessionDirectory = activeRoot(host.core.conversation.workspace).path;
    const terminal = await host.handlers.terminalOpen({ cols: 80, rows: 24 });
    expect(terminal.cwd).toBe("/");
    host.handlers.terminalWrite({ id: terminal.id, inputText: 'echo "terminal-root:$(pwd):end"\r' });
    await until(() =>
      (host.handlers.terminalAttach({ id: terminal.id }) as string).includes("terminal-root:/:end"),
    );
    expect(activeRoot(host.core.conversation.workspace).path).toBe(sessionDirectory);
  } finally {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
    await done();
  }
});

test("terminals belong to their workspace: B neither sees nor receives A's, and A -> B -> A gets them back", async () => {
  const shell = process.env.SHELL;
  process.env.SHELL = "/bin/sh";
  const { f: harness, host, events, done } = await setup({ quiet: true });
  try {
    const file = join(harness.directory, "other.code-workspace");
    await writeFile(file, '{"folders":[{"path":"repo"}]}');
    await host.handlers.workspaceOpen({ path: harness.repo });
    const firstWorkspaceId = host.core.conversation.workspace.id;
    const { id } = await host.handlers.terminalOpen({ cols: 80, rows: 24 });
    host.handlers.terminalWrite({ id, inputText: "echo original-$((20+22))\r" });
    await until(() =>
      (host.handlers.terminalAttach({ id }) as string).includes("original-42"),
    );
    await host.handlers.workspaceOpen({ path: file });
    expect(host.core.conversation.workspace.id).not.toBe(firstWorkspaceId);
    expect(
      host.snapshot().terminals.map((terminal) => terminal.id),
    ).not.toContain(id);
    expect((await host.handlers.mentionSources(undefined)).terminals).toEqual(
      [],
    );
    expect(
      await rejection(() =>
        host.handlers.mentionRead({ kind: "terminal", id }),
      ),
    ).toBe(t("mentions.terminalGone"));
    const sent = events.length;
    host.handlers.terminalWrite({ id, inputText: "echo hidden-$((40+2))\r" });
    expect(host.handlers.terminalAttach({ id })).toBe("");
    host.handlers.terminalClose({ id });
    await Bun.sleep(50);
    expect(
      events
        .slice(sent)
        .some(
          (event) => event.name === "terminalData" && event.payload.id === id,
        ),
    ).toBe(false);
    await host.handlers.workspaceOpen({ path: harness.repo });
    expect(host.core.conversation.workspace.id).toBe(firstWorkspaceId);
    expect(host.handlers.terminalAttach({ id })).toContain("original-42");
    expect(host.handlers.terminalAttach({ id })).not.toContain("hidden-42");
    expect(host.snapshot().terminals.map((terminal) => terminal.id)).toContain(
      id,
    );
    expect(
      (await host.handlers.mentionSources(undefined)).terminals.map(
        (terminal) => terminal.id,
      ),
    ).toEqual([id]);
    host.handlers.terminalClose({ id });
  } finally {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
    await done();
  }
});

test("opening a folder never substitutes the workspace file it contains", async () => {
  const { f: harness, host, done } = await setup({ quiet: true });
  try {
    await writeFile(
      join(harness.repo, "only.code-workspace"),
      '{"folders":[{"path":".."}]}',
    );
    await host.handlers.workspaceOpen({ path: harness.repo });
    expect(host.core.conversation.workspace.source).toBeUndefined();
    expect(
      host.core.conversation.workspace.folders.map((root) => root.path),
    ).toEqual([harness.repo]);
  } finally {
    await done();
  }
});

test("a workspace with every folder missing remains open with unavailable explorer roots", async () => {
  const { f: harness, host, done } = await setup({ quiet: true });
  try {
    const file = join(harness.directory, "offline.code-workspace");
    await writeFile(file, '{"folders":[{"path":"gone","name":"Offline"}]}');
    await host.handlers.workspaceOpen({ path: file });
    const { snapshot } = await host.handlers.ready(undefined);
    expect(snapshot.welcome).toBe(false);
    expect(snapshot.conversation.workspace.folders).toMatchObject([
      { name: "Offline", available: false },
    ]);
    expect(await host.handlers.workspaces(undefined)).toContain(file);
    expect(
      await rejection(() => host.handlers.terminalOpen({ cols: 80, rows: 24 })),
    ).toBe(t("workspace.activeUnavailable"));
  } finally {
    await done();
  }
});

test("a workspace supplied at startup is remembered by file even with no available roots", async () => {
  const {
    host,
    f: harness,
    done,
  } = await setup({
    quiet: true,
    workspace: async (harness) => {
      const file = join(harness.directory, "startup.code-workspace");
      await writeFile(
        file,
        '{"folders":[{"path":"offline","name":"Offline"}]}',
      );
      return file;
    },
  });
  try {
    const file = join(harness.directory, "startup.code-workspace");
    expect(host.core.conversation.workspace.source).toBe(file);
    expect((await host.handlers.ready(undefined)).snapshot.welcome).toBe(false);
    expect((await host.handlers.workspaces(undefined))[0]).toBe(file);
    host.handlers.pluginsRefresh(undefined);
    await until(() => !!(host as any).rtk);
    expect(host.core.store.preference("desktop:last-workspace")).toBe(file);
  } finally {
    await done();
  }
});

test("Unavailable RTK is reported and leaves the agent session settings alone", async () => {
  const { native, host, view, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    await until(() => !!view().rtk);
    expect(view().rtk).toEqual({
      state: "absent",
      available: false,
      enabled: true,
      engines: {
        codex: { configured: false },
        claude: { configured: false },
        antigravity: { configured: false },
        cursor: { configured: false },
        opencode: { configured: false },
        "acp:qwen-code": { configured: false },
        "acp:kimi-code": { configured: false },
      },
    });
    await host.handlers.pluginConnect({ id: "codex" });
    await host.handlers.submit({ text: "hello" });
    await until(() => native.codex.sessions.length > 0);
    expect(native.codex.sessions[0]!.options.rtk).toBeUndefined();
    expect(native.codex.sessions[0]!.options.instructions).not.toContain(
      rtkInstruction,
    );
    expect(
      await rejection(() => host.handlers.rtkConfigure({ engine: "codex" })),
    ).toBe(t("rtk.notInstalled"));
    expect(view().terminals).toEqual([]);
  } finally {
    await done();
  }
});

test("agents started by the host use rtk by default, until the switch is turned off", async () => {
  const { native, host, view, done, rtk } = await setup({ rtk: true });
  try {
    await host.handlers.ready(undefined);
    await until(() => !!view().rtk);
    expect(view().rtk).toMatchObject({
      available: true,
      version: "9.9.9",
      enabled: true,
      savings: { tokens: 1500, percent: 42 },
    });
    await host.handlers.pluginConnect({ id: "claude" });
    await until(
      () => native.claude.sessions.length > 0 && !host.core.switching,
    );
    expect(native.claude.sessions[0]!.options.rtk).toBe(rtk!);
    await host.handlers.pluginConnect({ id: "antigravity" });
    await host.core.switch("antigravity");
    expect(native.antigravity.sessions[0]!.options.instructions).toContain(
      rtkInstruction,
    );

    await host.handlers.extensionEnable({ id: "tool:rtk", enabled: false });
    await until(() => view().rtk?.enabled === false);
    expect(host.core.store.preference("rtk")).toBe("0");
    await host.handlers.pluginConnect({ id: "codex" });
    await host.core.switch("codex");
    expect(native.codex.sessions[0]!.options.instructions).not.toContain(
      rtkInstruction,
    );
    await host.handlers.sessionNew(undefined);
    await until(() => view().rtk?.enabled === false);
    await host.handlers.extensionEnable({ id: "tool:rtk", enabled: true });
    await until(() => view().rtk?.enabled === true);
  } finally {
    await done();
  }
});

test("configuring an agent for rtk runs the official rtk init in a terminal that stays, and the status follows", async () => {
  const { f: harness, host, view, done, rtk } = await setup({ rtk: true });
  try {
    await host.handlers.ready(undefined);
    await until(() => !!view().rtk);
    expect(view().rtk!.engines.codex.configured).toBe(false);
    expect(
      await rejection(() =>
        host.handlers.rtkConfigure({ engine: "nope" as any }),
      ),
    ).toBe(t("cmd.chooseEngine"));
    await mkdir(join(harness.directory, "home/.codex"), { recursive: true });
    await writeFile(
      join(harness.directory, "home/.codex/AGENTS.md"),
      "@RTK.md\n",
    );
    const terminal = await host.handlers.rtkConfigure({ engine: "codex" });
    expect(terminal).toMatchObject({
      kind: "setup",
      engine: "codex",
      title: "RTK · Codex",
    });
    await until(() => view().rtk?.engines.codex.configured === true);
    expect(view().terminals).toMatchObject([
      { id: terminal.id, kind: "setup", exitCode: 0 },
    ]);
    await until(() =>
      (host.handlers.terminalAttach({ id: terminal.id }) as string).includes(
        "configured: init -g --codex",
      ),
    );
    for (const engine of ["claude", "antigravity"] as const)
      await host.handlers.rtkConfigure({ engine });
    await until(
      () =>
        view().terminals.length === 3 &&
        view().terminals.every((terminal) => terminal.exitCode === 0),
    );
    const inits = (await Bun.file(rtk + ".calls").text())
      .split("\n")
      .filter((line) => line.startsWith("init"));
    expect(inits.sort()).toEqual([
      "init --agent antigravity",
      "init -g --auto-patch",
      "init -g --codex",
    ]);
  } finally {
    await done();
  }
});

test("native subagents reach the webview under their owner, and one left running keeps its session alive", async () => {
  const { native, host, view, toasts, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    await host.handlers.pluginConnect({ id: "claude" });
    await until(
      () => host.core.main.engine === "claude" && !host.core.switching,
    );
    expect(view().nativeAgents).toEqual([]);
    await host.handlers.submit({ text: "work" });
    await until(
      () => native.claude.sessions.length > 0 && !host.core.main.busy,
    );
    const first = host.core;
    const id = first.conversation.id;
    const { sink } = native.claude.sessions.at(-1)!;
    sink.emit({
      type: "subagent",
      id: "call-1",
      name: "Explore",
      title: "Map the code",
      state: "running",
      background: true,
    });
    await until(() => view().nativeAgents.length === 1);
    expect(view().nativeAgents[0]).toMatchObject({
      id: "call-1",
      actorId: view().principal.id,
      engine: "claude",
      name: "Explore",
      title: "Map the code",
      state: "running",
    });
    expect(view().tasks).toEqual([]);

    await host.handlers.sessionNew(undefined);
    await until(() => view().conversation.id !== id);
    expect(view().background).toMatchObject([{ id }]);
    expect(view().nativeAgents).toEqual([]);
    expect((first as any).closing).toBe(false);
    sink.emit({
      type: "subagent",
      id: "call-1",
      title: "",
      state: "completed",
      detail: "Done.",
    });
    expect(first.nativeAgents[0]).toMatchObject({
      title: "Map the code",
      state: "completed",
    });
    await until(() => view().background.length === 0, 5000);
    expect(toasts().at(-1)).toEqual({
      kind: "info",
      text: t("host.backgroundDone", { title: first.conversation.title }),
    });
  } finally {
    await done();
  }
});

test("a first message refused after the person switched conversations stays in the one it was meant for", async () => {
  const { f: harness, host, last, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    let destination!: typeof host.core;
    (host as any).submitUserMessage = async () => {
      destination = host.core;
      destination.log(destination.main, "already talking", "user");
      destination.store.setPreference(`draft:${destination.conversation.id}`, "typed meanwhile");
      await host.handlers.sessionNew({ path: harness.repo });
      return false;
    };
    await (host as any).startSession(harness.repo, "first words");
    expect(host.core.conversation.id).not.toBe(destination.conversation.id);
    expect(last("restoreDraft")).toBeUndefined();
    expect(host.core.store.preference(`draft:${destination.conversation.id}`)).toBe("typed meanwhile\n\nfirst words");
  } finally {
    await done();
  }
});

test("a rejected message cannot duplicate the whiteboard in a newer draft after switching conversations", async () => {
  const { host, last, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const destination = host.core;
    const conversationId = destination.conversation.id;
    const original = { id: "old", kind: "file", name: "old.png", path: "/old.png", source: "whiteboard" } as const;
    const updated = { ...original, id: "new", name: "new.png", path: "/new.png" };
    const document = { id: "notes", kind: "file", name: "notes.pdf", path: "/notes.pdf" } as const;
    const accepted = deferred<boolean>();
    const submission = spyOn(destination, "submitMessage").mockImplementation(() => accepted.promise);
    await host.handlers.submit({ text: "first", attachments: [original, document] });
    await until(() => submission.mock.calls.length === 1);
    await host.handlers.saveDraft({ text: "newer", attachments: [updated] });
    await host.handlers.sessionNew(undefined);
    expect(host.core.conversation.id).not.toBe(conversationId);
    accepted.resolve(false);
    await until(() => host.core.store.preference(`draft:${conversationId}`) === "newer\n\nfirst");
    expect(last("restoreDraft")).toBeUndefined();
    await host.handlers.sessionOpen({ id: conversationId });
    const { snapshot } = await host.handlers.ready(undefined);
    expect(snapshot.draft.attachments).toEqual([updated, document]);
  } finally {
    await done();
  }
});

test("with no folder chosen a message is refused: the placeholder workspace is nobody's project", async () => {
  const { host, toasts, last, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    (host as any).isWelcomeScreen = true;
    const sessions = Object.values(
      (host as any).options.native as Record<string, { sessions: unknown[] }>,
    );
    await host.handlers.submit({ text: "do something" });
    expect(toasts().at(-1)).toEqual({
      kind: "error",
      text: t("host.noFolder"),
    });
    expect(last("restoreDraft")).toEqual({
      text: "do something",
      attachments: [],
    });
    expect(sessions.every((adapter) => adapter.sessions.length === 0)).toBe(
      true,
    );
  } finally {
    await done();
  }
});

function stateIn(directory: string) {
  const saved = process.env.CODEBUN_STATE_DIR;
  process.env.CODEBUN_STATE_DIR = join(directory, "state");
  return () => {
    if (saved === undefined) delete process.env.CODEBUN_STATE_DIR;
    else process.env.CODEBUN_STATE_DIR = saved;
  };
}
const base64 = (text: string) => Buffer.from(text).toString("base64");
const heard = (
  mic: ReturnType<typeof fakeVoice>["mics"][number],
  words: string,
) => {
  mic.options.onRecorded?.();
  mic.text.resolve(words);
};

test("pasted bytes become a private file under CodeBun's state, safely named, that the page may read", async () => {
  const { f: harness, host, done } = await setup();
  const restore = stateIn(harness.directory);
  try {
    await host.handlers.ready(undefined);
    const first = await host.handlers.attachBytes({
      name: "../../etc/pass\u0000wd.txt",
      base64: base64("hello"),
    });
    expect(first).toMatchObject({ kind: "file", name: "passwd.txt" });
    const { path } = first as { path: string };
    expect(path).toEndWith("/state/clipboard/passwd.txt");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await host.handlers.fileRead({ path })).text).toBe("hello");
    const second = await host.handlers.attachBytes({
      name: "C:\\Users\\someone\\passwd.txt",
      base64: base64("other"),
    });
    expect(second.name).toMatch(/^passwd-.+\.txt$/);
    expect(await Bun.file(path).text()).toBe("hello");
    const image = await host.handlers.attachBytes({
      name: "\u0007.png",
      base64: base64("png"),
    });
    expect(image.name).toMatch(/^colado-.+\.png$/);
    const nameless = await host.handlers.attachBytes({
      name: "..",
      base64: base64("x"),
    });
    expect(nameless.name).toMatch(/^colado-.+\.bin$/);
    expect((nameless as { path: string }).path).toContain("/state/clipboard/");

    const neighbour = join(path, "../other.txt");
    await writeFile(neighbour, "x");
    expect(
      await rejection(() => host.handlers.fileRead({ path: neighbour })),
    ).toBe(t("composer.invalidPath"));
    expect(
      await rejection(() =>
        host.handlers.attachBytes({ name: "a.txt", base64: "" }),
      ),
    ).toBe(t("host.attachEmpty"));
    expect(
      await rejection(() =>
        host.handlers.attachBytes({ name: "a.txt", base64: 7 as any }),
      ),
    ).toBe(t("host.attachEmpty"));
    const large = Buffer.alloc(25 * 1024 * 1024 + 1).toString("base64");
    expect(
      await rejection(() =>
        host.handlers.attachBytes({ name: "large.bin", base64: large }),
      ),
    ).toBe(t("host.attachTooLarge", { limit: 25 }));
    expect(await Bun.file(join(path, "../large.bin")).exists()).toBe(false);
  } finally {
    restore();
    await done();
  }
});

test("files copied to the clipboard arrive as attachments the page may read", async () => {
  const { f: harness, host, done } = await setup();
  const saved = {
    PATH: process.env.PATH,
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
  };
  try {
    await host.handlers.ready(undefined);
    const copied = join(harness.directory, "copied.txt");
    await writeFile(copied, "from the clipboard\n");
    const bin = join(harness.directory, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "wl-paste"),
      `#!/bin/sh\nif [ "$1" = "--list-types" ]; then echo text/uri-list; else printf 'file://%s\\r\\n' "${copied}"; fi\n`,
    );
    await chmod(join(bin, "wl-paste"), 0o755);
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.WAYLAND_DISPLAY = "wayland-test";
    expect(
      await rejection(() => host.handlers.fileRead({ path: copied })),
    ).toBe(t("composer.invalidPath"));
    expect(await host.handlers.clipboardRead(undefined)).toMatchObject({
      attachments: [{ kind: "file", name: "copied.txt", path: copied }],
    });
    expect((await host.handlers.fileRead({ path: copied })).text).toBe(
      "from the clipboard\n",
    );
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await done();
  }
});

test("a dictation records, transcribes and gives the text back; one at a time, and never without recognition", async () => {
  const { host, view, last, voice, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    voice.installed = false;
    expect(await rejection(() => host.handlers.dictationStart(undefined))).toBe(
      t("voice.notInstalled"),
    );
    expect(voice.mics).toEqual([]);
    voice.other = true;
    expect((await host.handlers.ready(undefined)).snapshot.voice).toMatchObject({
      installed: false,
      canDictate: true,
    });
    await host.handlers.dictationStart(undefined);
    await until(() => view().voice.dictation === "recording");
    const mic = voice.mics[0]!;
    expect(mic.options.untilSilence).toBeFalsy();
    mic.options.onLevel!(0.5);
    expect(last("microphoneLevel")).toBe(0.5);
    expect(await rejection(() => host.handlers.dictationStart(undefined))).toBe(
      t("voice.dictating"),
    );
    voice.installed = true;
    expect(await rejection(() => host.handlers.callStart(undefined))).toBe(
      t("voice.dictating"),
    );

    mic.options.onPreview!("escrita");
    expect(last("dictationPreview")).toBe("escrita");
    mic.options.onPreview!("escreva");
    expect(last("dictationPreview")).toBe("escreva");
    expect(last("dictationTextChunk")).toBeUndefined();
    mic.options.onPiece!("escreva");
    expect(last("dictationTextChunk")).toBe("escreva");
    mic.options.onPreview!("um texto");
    const stopped = host.handlers.dictationStop(undefined);
    await until(() => view().voice.dictation === "transcribing");
    mic.options.onPreview!("late preview");
    expect(last("dictationPreview")).toBe("um texto");
    mic.text.resolve("um teste");
    expect(await stopped).toBe("escreva um teste");
    await until(() => view().voice.dictation === undefined);
    expect(await host.handlers.dictationStop(undefined)).toBe("");
    expect(voice.mics).toHaveLength(1);
  } finally {
    await done();
  }
});

test("a dictation cancelled, or cut by a reload, closes the microphone and reports nothing more", async () => {
  const { host, view, events, voice, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    await host.handlers.dictationStart(undefined);
    await until(() => view().voice.dictation === "recording");
    voice.mics[0]!.options.onPiece!("discard this");
    await host.handlers.dictationCancel(undefined);
    await until(
      () => voice.mics[0]!.cancelled && view().voice.dictation === undefined,
    );
    events.length = 0;
    voice.mics[0]!.options.onLevel!(0.9);
    voice.mics[0]!.options.onRecorded!();
    voice.mics[0]!.options.onPreview!("late preview");
    voice.mics[0]!.options.onPiece!("ignore this");
    await Bun.sleep(40);
    expect(events).toEqual([]);

    await host.handlers.dictationStart(undefined);
    const reloaded = await host.handlers.ready(undefined);
    expect(reloaded.snapshot.voice.dictation).toBeUndefined();
    await until(() => voice.mics[1]!.cancelled);

    voice.broken = t("voice.noRecorder");
    expect(await rejection(() => host.handlers.dictationStart(undefined))).toBe(
      t("voice.noRecorder"),
    );
    voice.broken = undefined;
    await host.handlers.dictationStart(undefined);
    await until(() => view().voice.dictation === "recording");
    const mic = voice.mics.at(-1)!;
    mic.options.onPiece!("keep");
    const stopped = host.handlers.dictationStop(undefined);
    mic.text.resolve("this");
    expect(await stopped).toBe("keep this");
  } finally {
    await done();
  }
});

test("dictation exposes opening and capture failures, and a cancelled ASR never restores text", async () => {
  const { host, view, toasts, voice, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    voice.opening = deferred<void>();
    const opening = host.handlers.dictationStart(undefined);
    await until(() => view().voice.dictation === "starting");
    await host.handlers.dictationCancel(undefined);
    voice.opening.resolve();
    await opening;
    await until(
      () => voice.mics[0]!.cancelled && view().voice.dictation === undefined,
    );
    expect(view().voice.dictation).toBeUndefined();
    voice.opening = undefined;

    await host.handlers.dictationStart(undefined);
    voice.mics[1]!.text.reject(new Error("capture lost"));
    await until(() => view().voice.dictation === undefined);
    expect(toasts().at(-1)).toEqual({ kind: "error", text: "capture lost" });

    await host.handlers.dictationStart(undefined);
    const stopped = host.handlers.dictationStop(undefined);
    await until(() => view().voice.dictation === "transcribing");
    await host.handlers.dictationCancel(undefined);
    await host.handlers.dictationStart(undefined);
    voice.mics[2]!.text.resolve("late transcription");
    expect(await stopped).toBeNull();
    await until(() => view().voice.dictation === "recording");
    expect(voice.mics[3]!.cancelled).toBe(false);
  } finally {
    voice.opening?.resolve();
    await done();
  }
});

test("voice setup shows names before download and cannot override Kokoro with a saved or legacy engine choice", async () => {
  const { host, view, voice, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    host.core.store.setPreference("voice:engine", "supertonic");
    voice.kokoro = false;
    await host.handlers.voiceSettings({ language: "pt" });
    await until(() => view().voice.kokoro?.installed === false);
    expect(view().voice.kokoro!.speakers.filter(Boolean)).toEqual(["Dora", "Santa", "Alex"]);
    expect(view().voice).toMatchObject({ installed: false, canDictate: true, downloadBytes: 109e6 });
    expect(await rejection(() => host.handlers.voiceSample({ speaker: 5 }))).toBe(t("voice.notInstalled"));
    await host.handlers.voiceInstall({ engine: "supertonic" } as any);
    expect(voice.selectedEngine).toBe("kokoro");
    voice.kokoro = true;
    voice.download!.done.resolve();
    await until(() => view().voice.installed);
    expect(view().voice.downloadBytes).toBe(0);
    expect(view().voice.kokoro!.speakers[5]).toBe("Santa");
    await host.handlers.voiceSettings({ language: "it" });
    await until(() => view().voice.kokoro === undefined);
    await host.handlers.voiceInstall(undefined);
    expect(voice.selectedEngine).toBe("supertonic");
    voice.download!.done.resolve();
    await host.handlers.voiceSettings({ language: "pt" });
    await until(() => view().voice.kokoro?.installed === true);
    expect(view().voice.kokoro!.speakers[6]).toBe("Alex");
  } finally {
    await done();
  }
});

test("voice setup ignores a saved Phonon selection without changing the speaker", async () => {
  const { host, voice, view, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    host.core.store.setPreference("voice:engine", "phonon");
    host.core.store.setPreference("voice:speaker", "6");
    host.core.store.setPreference("voice:speed", "1.75");
    voice.kokoro = true;
    await host.handlers.voiceSettings({ language: "pt" });
    await until(() => view().voice.kokoro?.installed === true);
    await host.handlers.voiceInstall(undefined);
    expect(voice.selectedEngine).toBe("kokoro");
    voice.download!.done.resolve();
    await until(() => view().voice.installing === undefined);
    expect(host.core.store.preference("voice:engine")).toBe("phonon");
    const settings = await host.handlers.voiceSettings(undefined);
    expect(settings.speaker).toBe(6);
    expect(settings).not.toHaveProperty("speed");
    expect(host.core.store.preference("voice:speed")).toBe("1.75");
  } finally {
    await done();
  }
});

test("downloading the voice reports progress about ten times a second, and a failure is a toast", async () => {
  const { host, view, toasts, voice, done } = await setup();
  try {
    voice.installed = false;
    const first = await host.handlers.ready(undefined);
    expect(first.snapshot.voice).toEqual({
      supported: true,
      installed: false,
      canDictate: false,
      downloadBytes: 644e6,
    } as any);
    await host.handlers.voiceInstall(undefined);
    await until(() => view().voice.installing === 0);
    const download = voice.download!;
    await host.handlers.voiceInstall(undefined);
    expect(voice.download).toBe(download);
    download.progress(0.25);
    await until(() => view().voice.installing === 0.25);
    download.progress(0.3);
    download.progress(0.35);
    await Bun.sleep(50);
    expect(view().voice.installing).toBe(0.25);
    await Bun.sleep(70);
    download.progress(0.5);
    await until(() => view().voice.installing === 0.5);

    download.done.reject(new Error("no network"));
    await until(() => view().voice.installing === undefined);
    expect(toasts()).toEqual([{ kind: "error", text: "no network" }]);
    expect(view().voice.installed).toBe(false);

    await host.handlers.voiceInstall(undefined);
    await until(() => view().voice.installing === 0);
    voice.installed = true;
    voice.download!.done.resolve();
    await until(() => view().voice.installed === true);
    expect(view().voice).toEqual({
      supported: true,
      installed: true,
      canDictate: true,
      downloadBytes: 0,
    } as any);
    expect(toasts()).toHaveLength(1);
  } finally {
    await done();
  }
});

const callTranscript = (events: { name: keyof Events; payload: any }[]) => {
  const rows = new Map<number, { role: string; text: string }>();
  for (const event of events) {
    if (event.name !== "callTranscript") continue;
    if (event.payload.reset) rows.clear();
    for (const row of event.payload.rows) rows.set(row.id, row);
  }
  return [...rows.values()].map((row) =>
    row.role === "tool"
      ? [row.role, JSON.parse(row.text)]
      : [row.role, row.text],
  );
};
async function answered(context: Awaited<ReturnType<typeof connected>>) {
  const { host, native, voice, view } = context;
  await host.handlers.pluginConnect({ id: "codex" });
  await host.handlers.setCallAgent({ engine: "codex" });
  await host.handlers.callStart(undefined);
  await until(() => voice.speeches.length === 1);
  voice.speeches[0]!.done.resolve();
  await until(
    () => view().voice.call?.state === "listening" && voice.mics.length === 2,
  );
  return native.codex.sessions.at(-1)!;
}

test("a call rings while the attendant's session opens, greets, hears the person and says the attendant's answer; the main chat is not touched", async () => {
  const context = await connected(await setup());
  const { native, host, view, last, events, voice, done } = context;
  try {
    const principal = native.claude.sessions.at(-1)!;
    const transcript = host.core.messages().length;
    const gate = deferred<void>();
    const open = native.claude.open.bind(native.claude);
    native.claude.open = async (options, sink) => {
      await gate.promise;
      return open(options, sink);
    };
    await host.handlers.callStart(undefined);
    await until(() => view().voice.call?.state === "connecting");
    expect(view().voice.call).toEqual({
      state: "connecting",
      muted: false,
      agent: { engine: "claude" },
    });
    expect(voice.tones).toMatchObject([
      { name: "ring", loop: true, stopped: undefined },
    ]);
    expect(voice.mics).toHaveLength(1);
    expect(voice.mics[0]!.options.untilSilence).toBeFalsy();
    expect(voice.mics[0]!.options.hold).toBe(true);
    expect(voice.speeches).toEqual([]);

    gate.resolve();
    await until(() => voice.speeches.length === 1);
    expect(voice.tones).toMatchObject([
      { name: "ring", stopped: "soft" },
      { name: "answer", loop: false },
    ]);
    expect(voice.speeches[0]).toMatchObject({ language: "pt" });
    expect(t("call.greeting").split("\n")).toContain(voice.speeches[0]!.text);
    const attendant = native.claude.sessions.at(-1)!;
    expect(attendant).not.toBe(principal);
    expect(attendant.options.mode).toBe("plan");
    expect(attendant.prompts).toEqual([]);
    await until(() => view().voice.call?.state === "speaking");
    expect(view().voice.call!.answeredAt).toBeGreaterThan(Date.now() - 5000);
    expect(voice.mics[0]!.cancelled).toBe(true);

    voice.speeches[0]!.overrides!.onPiece!({
      text: t("call.greeting"),
      levels: [0.4],
      durationMs: 50,
      frameMs: 50,
    })?.();
    expect(last("callSpeech")).toEqual({
      text: t("call.greeting"),
      level: 0,
      rowId: null,
      script: voice.speeches[0]!.text,
    });
    voice.speeches[0]!.done.resolve();
    await until(
      () => voice.mics.length === 2 && view().voice.call?.state === "listening",
    );
    expect(last("callSpeech")).toEqual({ text: "", level: 0, rowId: null, script: "" });
    const mic = voice.mics[1]!;
    expect(mic.options.untilSilence).toBe(true);
    mic.options.onLevel!(0.4);
    expect(last("microphoneLevel")).toBe(0.4);
    mic.options.onRecorded!();
    await until(() => view().voice.call?.state === "transcribing");
    native.claude.hold = true;
    mic.text.resolve("qual é o plano");
    await until(() => !!attendant.wait);
    await until(() => view().voice.call?.state === "thinking");
    expect(attendant.prompts).toEqual(["qual é o plano"]);

    attendant.sink.emit({ type: "reasoning", text: "thinking about it" });
    attendant.sink.emit({ type: "text", text: "O plano é simples." });
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => view().voice.call?.state === "speaking");
    expect(voice.speeches[1]).toMatchObject({
      text: "O plano é simples.",
      language: "pt",
    });
    expect(voice.mics).toHaveLength(2);
    voice.speeches[1]!.done.resolve();
    await until(
      () => voice.mics.length === 3 && view().voice.call?.state === "listening",
    );

    heard(voice.mics[2]!, "");
    await until(
      () => voice.mics.length === 4 && view().voice.call?.state === "listening",
    );
    expect(attendant.prompts).toHaveLength(1);

    await until(() => callTranscript(events).length === 2);
    expect(callTranscript(events)).toEqual([
      ["user", "qual é o plano"],
      ["assistant", "O plano é simples."],
    ]);
    expect(
      events.find((event) => event.name === "callTranscript")!.payload,
    ).toMatchObject({ reset: true });
    expect(principal.prompts).toEqual([]);
    expect(host.core.main.session).toBe(principal.session);
    expect(host.core.messages()).toHaveLength(transcript);

    await host.handlers.callEnd(undefined);
    await until(() => view().voice.call === undefined && !host.core.attendant);
    expect(voice.tones.at(-1)).toMatchObject({ name: "hangup", loop: false });
    expect(voice.mics[3]!.cancelled).toBe(true);
    expect(voice.recognizerStops).toBe(1);
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("the attendant hands work to the principal and tells its result when it arrives, without talking over the person", async () => {
  const context = await connected(await setup());
  const { native, host, view, events, voice, done } = context;
  try {
    const attendant = await answered(context);
    native.claude.hold = true;
    const actor = host.core.attendant!.id;
    host.core.askPrincipal(actor, "Rode os testes");
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    const principal = native.claude.sessions.at(-1)!;
    expect(
      host.core.messages().findLast((row) => row.role === "user")!.text,
    ).toBe(`${t("call.request")}\nRode os testes`);
    await host.handlers.submit({ text: "typed meanwhile" });
    await until(() => view().queue.length === 1);
    await until(() => callTranscript(events).length === 1);
    expect(callTranscript(events)).toEqual([
      [
        "tool",
        {
          title: "Rode os testes",
          target: "principal",
          kind: "delegate",
          state: "running",
        },
      ],
    ]);
    expect(view().voice.call?.state).toBe("listening");

    principal.sink.emit({ type: "text", text: "Os 12 testes passam." });
    principal.wait!.resolve({ text: "", status: "completed" });
    await until(() => attendant.prompts.length === 1);
    expect(voice.mics[1]!.cancelled).toBe(true);
    expect(attendant.prompts[0]).toContain("Os 12 testes passam.");
    await until(() => voice.speeches.length === 2);
    expect(voice.speeches[1]!.text).toBe("Reply codex");
    await until(() => callTranscript(events)[0]![1].state === "completed");
    voice.speeches[1]!.done.resolve();
    await until(
      () => voice.mics.length === 3 && view().voice.call?.state === "listening",
    );

    await until(() => principal.prompts.length === 2 && !!principal.wait);
    host.core.askPrincipal(actor, "Agora o lint");
    principal.wait!.resolve({ text: "", status: "completed" });
    await until(() => principal.prompts.length === 3 && !!principal.wait);
    voice.mics[2]!.options.onLevel!(0.6);
    voice.mics[2]!.options.onSpeech!();
    principal.sink.emit({ type: "text", text: "Lint limpo." });
    principal.wait!.resolve({ text: "", status: "completed" });
    await until(() => !host.core.main.busy);
    await Bun.sleep(40);
    expect(voice.mics[2]!.cancelled).toBe(false);
    expect(attendant.prompts).toHaveLength(1);
    heard(voice.mics[2]!, "e o que mais falta?");
    await until(() => attendant.prompts.length === 2);
    expect(attendant.prompts[1]).toContain("Lint limpo.");
    expect(attendant.prompts[1]).toEndWith("e o que mais falta?");

    await until(() => voice.speeches.length === 3);
    voice.speeches[2]!.done.resolve();
    await until(
      () => voice.mics.length === 4 && view().voice.call?.state === "listening",
    );
    voice.mics[3]!.options.onLevel!(0.9);
    host.core.askPrincipal(actor, "E os tipos");
    await until(() => principal.prompts.length === 4 && !!principal.wait);
    principal.sink.emit({ type: "text", text: "Tipos certos." });
    principal.wait!.resolve({ text: "", status: "completed" });
    await until(() => !host.core.main.busy);
    await until(() => attendant.prompts.length === 3);
    expect(voice.mics[3]!.cancelled).toBe(true);
    expect(attendant.prompts[2]).toContain("Tipos certos.");

    await until(() => voice.speeches.length === 4);
    host.core.askPrincipal(actor, "Continue depois da ligação");
    await until(() => !!principal.wait);
    await host.handlers.callEnd(undefined);
    await until(() => !host.core.attendant);
    expect(principal.wait).toBeDefined();
    expect(principal.prompts.at(-1)).toEndWith("Continue depois da ligação");
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("a notification waits for quiet speech to finish, even after the old meter hold expires", async () => {
  const context = await connected(await setup());
  const { host, view, voice, done } = context;
  try {
    const attendant = await answered(context);
    const mic = voice.mics[1]!;
    mic.options.onLevel!(0.29);
    mic.options.onSpeech!();
    await Bun.sleep(1600);
    host.core.askPrincipal(host.core.attendant!.id, "Check quietly");
    await until(() => host.core.callPending() || mic.cancelled);
    await Bun.sleep(40);
    expect(mic.cancelled).toBe(false);
    expect(view().voice.call?.state).toBe("listening");
    expect(attendant.prompts).toEqual([]);
    heard(mic, "Keep my quiet sentence");
    await until(() => attendant.prompts.length === 1);
    expect(attendant.prompts[0]).toContain("Check quietly");
    expect(attendant.prompts[0]).toEndWith("Keep my quiet sentence");
    await until(() =>
      callTranscript(context.events).some(([role]) => role === "user"),
    );
    expect(callTranscript(context.events)).toContainEqual([
      "user",
      "Keep my quiet sentence",
    ]);
  } finally {
    await done();
  }
});

test("interrupting a call drops what was being heard, stops the voice or stops the attendant's thinking, and listens afresh", async () => {
  const context = await connected(await setup());
  const { native, host, view, voice, done } = context;
  try {
    const attendant = await answered(context);
    voice.mics[1]!.options.onRecorded!();
    await until(() => view().voice.call?.state === "transcribing");
    await host.handlers.callInterrupt(undefined);
    await until(() => voice.mics.length === 3 && voice.mics[1]!.cancelled);
    await until(() => view().voice.call?.state === "listening");
    voice.mics[1]!.text.resolve("dropped words");
    await Bun.sleep(40);
    expect(attendant.prompts).toEqual([]);
    expect(view().voice.call?.state).toBe("listening");

    heard(voice.mics[2]!, "fale bastante");
    await until(() => view().voice.call?.state === "speaking");
    await host.handlers.callInterrupt(undefined);
    expect(voice.speeches[1]!.stopped).toBe(true);
    await until(() => voice.mics.length === 4);
    await until(() => view().voice.call?.state === "listening");
    await Bun.sleep(40);
    expect(voice.mics).toHaveLength(4);

    native.codex.hold = true;
    heard(voice.mics[3]!, "pense");
    await until(() => !!attendant.wait);
    await until(() => view().voice.call?.state === "thinking");
    attendant.sink.emit({ type: "text", text: "Half an ans" });
    await host.handlers.callInterrupt(undefined);
    await until(
      () => voice.mics.length === 5 && view().voice.call?.state === "listening",
    );
    expect(attendant.wait).toBeUndefined();
    await Bun.sleep(40);
    expect(voice.speeches).toHaveLength(2);
  } finally {
    for (const session of native.codex.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("the call emits the spoken words and output level for the attendant's row until interrupted", async () => {
  const context = await connected(await setup());
  const { events, host, last, native, voice, done } = context;
  const clock = spyOn(performance, "now");
  try {
    const attendant = await answered(context);
    const answer = "**O plano** é simples. Vamos seguir.";
    native.codex.hold = true;
    heard(voice.mics[1]!, "Qual é o plano?");
    await until(() => !!attendant.wait);
    attendant.sink.emit({ type: "text", text: answer });
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => voice.speeches.length === 2);
    const findAnswerRow = () =>
      events
        .filter((event) => event.name === "callTranscript")
        .flatMap((event) => (event.payload as Events["callTranscript"]).rows)
        .findLast((row) => row.role === "assistant" && row.text === answer);
    await until(() => !!findAnswerRow());
    const rowId = findAnswerRow()!.id;
    const onPiece = voice.speeches[1]!.overrides!.onPiece!;
    const script = voice.speeches[1]!.text;
    expect(script).toBe("O plano é simples. Vamos seguir.");

    clock.mockReturnValue(1000);
    const finishFirstPiece = onPiece({
      text: "O plano é simples.",
      levels: [0, 0.3, 0.65, 0],
      durationMs: 200,
      frameMs: 50,
    });
    expect(last("callSpeech")).toEqual({ text: "", level: 0, rowId, script });
    clock.mockReturnValue(1100);
    await until(() => last("callSpeech")?.text === "O plano é");
    expect(last("callSpeech")).toEqual({ text: "O plano é", level: 0.65, rowId, script });
    finishFirstPiece?.();
    expect(last("callSpeech")).toEqual({
      text: "O plano é simples.",
      level: 0,
      rowId,
      script,
    });

    const nextPiece = {
      text: "Vamos seguir.",
      levels: [0.5, 0.75],
      durationMs: 100,
      frameMs: 50,
    };
    const finishNextPiece = onPiece(nextPiece);
    clock.mockReturnValue(1140);
    await until(() => last("callSpeech")?.text === "O plano é simples. Vamos");
    expect(last("callSpeech")).toEqual({
      text: "O plano é simples. Vamos",
      level: 0.5,
      rowId,
      script,
    });

    const speechEventCount = () =>
      events.filter((event) => event.name === "callSpeech").length;
    const countBeforeInterrupt = speechEventCount();
    await host.handlers.callInterrupt(undefined);
    expect(last("callSpeech")).toEqual({ text: "", level: 0, rowId: null, script: "" });
    finishNextPiece?.();
    onPiece(nextPiece);
    await Bun.sleep(120);
    expect(speechEventCount()).toBe(countBeforeInterrupt + 1);
  } finally {
    clock.mockRestore();
    for (const session of native.codex.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("the call streams the person's words while they speak and hands the whole utterance to the attendant", async () => {
  const context = await connected(await setup());
  const { last, native, view, voice, done } = context;
  try {
    const attendant = await answered(context);
    const mic = voice.mics[1]!;
    expect(mic.options.onPiece).toBeFunction();
    mic.options.onPreview!("Queria");
    expect(last("callHearing")).toBe("Queria");
    mic.options.onPreview!("Quero saber");
    expect(last("callHearing")).toBe("Quero saber");
    mic.options.onPiece!("Quero saber");
    expect(last("callHearing")).toBe("Quero saber");
    mic.options.onPreview!("o que faz");
    expect(last("callHearing")).toBe("Quero saber o que faz");
    mic.options.onPiece!("o que falta");
    expect(last("callHearing")).toBe("Quero saber o que falta");
    mic.options.onPreview!("no programa");
    expect(last("callHearing")).toBe("Quero saber o que falta no programa");
    expect(attendant.prompts).toEqual([]);
    native.codex.hold = true;
    heard(mic, "no projeto");
    await until(() => !!attendant.wait);
    expect(attendant.prompts).toEqual(["Quero saber o que falta no projeto"]);
    expect(last("callHearing")).toBe("Quero saber o que falta no projeto");
    attendant.sink.emit({ type: "text", text: "Falta instalar." });
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => view().voice.call?.state === "speaking");
    expect(last("callHearing")).toBe("");
  } finally {
    for (const session of native.codex.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

const longCallRequest = "Quero revisar a qualidade do layout e a confiabilidade de todo o sistema.";

test("a preview prepares silent audio, then the final request and spoken acknowledgment run together", async () => {
  const context = await connected(await setup());
  const { native, voice, last, view, done } = context;
  try {
    const attendant = await answered(context);
    native.codex.hold = true;
    const microphone = voice.mics[1]!;
    microphone.options.onPreview!(longCallRequest);
    const cue = voice.speeches[1]!;
    expect(cue.text).toContain("qualidade, layout e confiabilidade");
    let released = false;
    void cue.overrides!.playAfter!.then(() => { released = true; });
    await Bun.sleep(callTimings.acknowledgeAfter + 10);
    expect(released).toBe(false);
    expect(attendant.prompts).toEqual([]);
    heard(microphone, longCallRequest);
    await until(() => !!attendant.wait && released);
    expect(attendant.prompts).toEqual([longCallRequest]);
    expect(voice.speeches).toHaveLength(2);
    const finish = cue.overrides!.onPiece!({ text: cue.text, levels: [], durationMs: 0, frameMs: 50 });
    await until(() => view().voice.call?.state === "speaking");
    attendant.wait!.resolve({ text: "Já revisei.", status: "completed" });
    await until(() => voice.speeches.length === 3);
    const answer = voice.speeches[2]!;
    expect(answer.text).toBe("Já revisei.");
    let canPlay = false;
    void answer.overrides!.playAfter!.then(() => { canPlay = true; });
    await Bun.sleep(5);
    expect(canPlay).toBe(false);
    finish?.();
    expect(last("callSpeech")).toMatchObject({ text: cue.text, rowId: null });
    cue.done.resolve();
    await until(() => canPlay);
    answer.done.resolve();
    await until(() => voice.mics.length === 3);
  } finally {
    await done();
  }
});

test("a revised transcript, fast answer or interruption discards prepared acknowledgments", async () => {
  const context = await connected(await setup());
  const { host, native, voice, done } = context;
  try {
    const attendant = await answered(context);
    native.codex.hold = true;
    for (const utterance of ["Como ficou?", longCallRequest]) {
      const microphone = voice.mics.at(-1)!;
      const microphoneCount = voice.mics.length;
      microphone.options.onPreview!(longCallRequest);
      const cue = voice.speeches.at(-1)!;
      heard(microphone, utterance);
      await until(() => !!attendant.wait);
      if (utterance !== longCallRequest) expect(cue.stopped).toBe(true);
      attendant.wait!.resolve({ text: "Foi bem.", status: "completed" });
      await until(() => voice.speeches.at(-1)?.text === "Foi bem.");
      expect(cue.stopped).toBe(true);
      voice.speeches.at(-1)!.done.resolve();
      await until(() => voice.mics.length > microphoneCount);
    }
    const microphone = voice.mics.at(-1)!;
    microphone.options.onPreview!(longCallRequest);
    const pending = voice.speeches.at(-1)!;
    await host.handlers.callInterrupt(undefined);
    expect(pending.stopped).toBe(true);
    await until(() => voice.mics.at(-1) !== microphone);
    heard(voice.mics.at(-1)!, "Tchau!");
    await until(() => voice.speeches.at(-1)?.text === textIn("pt", "call.farewell"));
    await host.handlers.callInterrupt(undefined);
    await until(() => voice.mics.length === 6);
    expect(voice.speeches.at(-1)!.stopped).toBe(true);
    expect(attendant.prompts).toEqual(["Como ficou?", longCallRequest]);
  } finally {
    await done();
  }
});

test("an active call lookup leaves the sign-off decision to the attendant", async () => {
  const context = await connected(await setup());
  const { native, host, voice, done } = context;
  try {
    const attendant = await answered(context);
    native.claude.hold = true;
    await host.core.spawn(host.core.attendant!.id, {
      name: "Lia", engine: "claude", prompt: "Check the test results",
    });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    heard(voice.mics[1]!, "Tchau!");
    await until(() => voice.speeches.length === 2);
    expect(attendant.prompts.at(-1)).toContain("Tchau!");
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("a local goodbye skips another turn while the principal finishes the handed-off work", async () => {
  const context = await connected(await setup());
  const { native, host, voice, view, done } = context;
  try {
    const attendant = await answered(context);
    native.claude.hold = true;
    native.codex.hold = true;
    const actorId = host.core.attendant!.id;
    heard(voice.mics[1]!, "Rode os testes");
    await until(() => !!attendant.wait);
    host.core.askPrincipal(actorId, "Rode os testes");
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    const principal = native.claude.sessions.at(-1)!;
    attendant.wait!.resolve({ text: "Já pedi.", status: "completed" });
    await until(() => voice.speeches.length === 2);
    voice.speeches[1]!.done.resolve();
    await until(() => voice.mics.length === 3);

    await host.handlers.voiceSettings({ language: "pt" });
    voice.mics[2]!.options.onPiece!("Ah, então.");
    heard(voice.mics[2]!, "Pode terminar. Tchau.");
    await until(() => voice.speeches.length === 3);
    expect(attendant.prompts).toEqual(["Rode os testes"]);
    expect(voice.speeches[2]!.text).toBe(textIn("pt", "call.farewell"));
    await until(() => view().voice.call?.state === "speaking");
    voice.speeches[2]!.done.resolve();
    await until(() => !view().voice.call && !host.core.attendant);
    expect(voice.mics).toHaveLength(3);
    expect(voice.tones.filter((tone) => tone.name === "hangup")).toHaveLength(1);
    expect(principal.wait).toBeDefined();
    principal.sink.emit({ type: "text", text: "Testes concluídos." });
    principal.wait!.resolve({ text: "", status: "completed" });
    await until(() => !host.core.main.busy);
    expect(host.core.messages().at(-1)?.text).toBe("Testes concluídos.");
    expect(voice.speeches).toHaveLength(3);
  } finally {
    for (const session of [...native.claude.sessions, ...native.codex.sessions])
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("interrupting a goodbye cancels hang-up and leaves the next reply on the line", async () => {
  const context = await connected(await setup());
  const { native, host, voice, view, done } = context;
  try {
    const attendant = await answered(context);
    native.codex.hold = true;
    heard(voice.mics[1]!, "Avise a equipe antes de desligar. Até mais.");
    await until(() => !!attendant.wait);
    host.core.requestCallEnd(host.core.attendant!.id);
    attendant.wait!.resolve({ text: "Tchau!", status: "completed" });
    await until(() => voice.speeches.length === 2);
    await host.handlers.callInterrupt(undefined);
    await until(() => voice.mics.length === 3);
    expect(voice.speeches[1]!.stopped).toBe(true);
    native.codex.hold = false;
    heard(voice.mics[2]!, "Obrigado, mas como se diz tchau em inglês?");
    await until(() => voice.speeches.length === 3);
    await until(() => view().voice.call?.state === "speaking");
    voice.speeches[2]!.done.resolve();
    await until(
      () => voice.mics.length === 4 && view().voice.call?.state === "listening",
    );
    expect(host.snapshot().voice.call?.state).toBe("listening");
  } finally {
    await done();
  }
});

test("an explicit hang-up command ends the call without another turn and leaves the chat as it was", async () => {
  const context = await connected(await setup());
  const { native, view, voice, done } = context;
  try {
    const attendant = await answered(context);
    heard(voice.mics[1]!, "Obrigado, pode desligar.");
    await until(() => view().voice.call === undefined);
    expect(attendant.prompts).toEqual([]);
    expect(voice.tones.at(-1)).toMatchObject({ name: "hangup" });
  } finally {
    for (const session of native.codex.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("the speech engine is warmed with the ring and stopped on every way a call ends", async () => {
  const context = await connected(await setup());
  const { host, last, view, voice, done } = context;
  try {
    await host.handlers.callStart(undefined);
    await until(() => voice.speeches.length === 1);
    expect(voice.speechEngine).toEqual(["warm:true"]);
    expect(voice.tones[0]).toMatchObject({ name: "ring" });
    await host.handlers.callEnd(undefined);
    await until(() => view().voice.call === undefined);
    expect(voice.speechEngine).toEqual(["warm:true", "stop"]);
    expect(last("callSpeech")).toEqual({ text: "", level: 0, rowId: null, script: "" });

    const open = (host as any).options.native.claude.open;
    voice.speechEngine.length = 0;
    (host as any).options.native.claude.open = async () => {
      throw new Error("no session");
    };
    await host.handlers.callStart(undefined);
    await until(() => voice.speechEngine.length === 2);
    expect(voice.speechEngine).toEqual(["warm:true", "stop"]);
    (host as any).options.native.claude.open = open;
  } finally {
    await done();
  }
});

test("a listening pause keeps the microphone open and never becomes a turn", async () => {
  const context = await connected(await setup());
  const { host, view, voice, done } = context;
  try {
    const attendant = await answered(context);
    const microphone = voice.mics[1]!;
    microphone.options.onSpeech!();
    microphone.options.onListeningPause!();
    const acknowledgement = voice.tones.at(-1)!;
    expect(acknowledgement.name).toBe("listening");
    microphone.options.onSpeechResumed!();
    expect(acknowledgement.stopped).toBe("now");
    expect(view().voice.call?.state).toBe("listening");
    expect(microphone.cancelled).toBe(false);
    expect(attendant.prompts).toEqual([]);
    await host.handlers.callInterrupt(undefined);
    microphone.options.onListeningPause!();
    expect(voice.tones.at(-1)).toBe(acknowledgement);
  } finally {
    await done();
  }
});

test("the attendant speaks stable phrases before turn completion and finishes the remaining text once", async () => {
  const context = await connected(await setup());
  const { native, voice, view, last, done } = context;
  try {
    const attendant = await answered(context);
    native.codex.hold = true;
    heard(voice.mics[1]!, "Como ficou?");
    await until(() => !!attendant.wait);
    attendant.sink.emit({ type: "reasoning", text: "Pensamento privado." });
    attendant.sink.emit({ type: "text", text: "O código está" });
    await Bun.sleep(150);
    expect(voice.speeches).toHaveLength(1);
    attendant.sink.emit({ type: "text", text: " pronto. Quer que" });
    await until(() => voice.speeches.length === 2);
    const first = voice.speeches[1]!;
    expect(first.text).toBe("O código está pronto.");
    await until(() => view().voice.call?.state === "speaking");
    first.overrides!.onPiece!({ text: first.text, levels: [], durationMs: 0, frameMs: 50 })?.();
    attendant.sink.emit({ type: "text", text: " eu teste?" });
    await until(() => voice.speeches.length === 3);
    const second = voice.speeches[2]!;
    expect(second.text).toBe("Quer que eu teste?");
    expect(second.overrides!.playAfter).toBe(first.done.promise);
    first.done.resolve();
    second.overrides!.onPiece!({ text: second.text, levels: [], durationMs: 0, frameMs: 50 })?.();
    expect(last("callSpeech")).toMatchObject({
      text: "O código está pronto. Quer que eu teste?",
      script: "O código está pronto. Quer que eu teste?",
    });
    second.done.resolve();
    await until(() => view().voice.call?.state === "thinking");
    expect(voice.mics).toHaveLength(2);
    attendant.sink.emit({ type: "text", text: " Posso começar agora" });
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => voice.speeches.length === 4);
    expect(voice.speeches[3]!.text).toBe("Posso começar agora");
    voice.speeches[3]!.done.resolve();
    await until(() => voice.mics.length === 3);
    expect(voice.speeches).toHaveLength(4);
  } finally {
    for (const session of native.codex.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("interrupting streamed speech stops both clips and the still running attendant", async () => {
  const context = await connected(await setup());
  const { host, native, voice, done } = context;
  try {
    const attendant = await answered(context);
    native.codex.hold = true;
    heard(voice.mics[1]!, "Como está?");
    await until(() => !!attendant.wait);
    attendant.sink.emit({ type: "text", text: "A revisão terminou." });
    await until(() => voice.speeches.length === 2);
    attendant.sink.emit({ type: "text", text: " Vou explicar." });
    await until(() => voice.speeches.length === 3);
    await host.handlers.callInterrupt(undefined);
    await until(() => voice.mics.length === 3);
    expect(attendant.wait).toBeUndefined();
    expect(voice.speeches.slice(1).every((speech) => speech.stopped)).toBe(true);
    expect(voice.speeches).toHaveLength(3);
  } finally {
    await done();
  }
});

test("a failed clip keeps the line closed until the attendant finishes", async () => {
  const context = await connected(await setup());
  const { native, view, voice, done, toasts } = context;
  try {
    const attendant = await answered(context);
    native.codex.hold = true;
    heard(voice.mics[1]!, "Está funcionando?");
    await until(() => !!attendant.wait);
    attendant.sink.emit({ type: "text", text: "Tudo certo." });
    await until(() => view().voice.call?.state === "speaking");
    voice.speeches[1]!.done.reject(new Error("no playback"));
    await until(() => view().voice.call?.state === "thinking");
    expect(voice.mics).toHaveLength(2);
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => voice.mics.length === 3);
    expect(voice.speeches).toHaveLength(2);
    expect(toasts()).toEqual([{ kind: "error", text: "no playback" }]);
  } finally {
    await done();
  }
});

test("while transcribing or thinking a soft tone plays after a delay and repeats, and stops on every transition", async () => {
  const saved = { ...callTimings };
  Object.assign(callTimings, { thinkAfter: 60, thinkEvery: 40 });
  const context = await connected(await setup());
  const { native, host, view, voice, done } = context;
  const beeps = () =>
    voice.tones.filter((tone) => tone.name === "thinking").length;
  try {
    const attendant = await answered(context);
    voice.mics[1]!.options.onRecorded!();
    await until(() => view().voice.call?.state === "transcribing");
    expect(beeps()).toBe(0);
    await until(() => beeps() >= 2);
    await host.handlers.callInterrupt(undefined);
    await until(() => view().voice.call?.state === "listening");
    let seen = beeps();
    await Bun.sleep(120);
    expect(beeps()).toBe(seen);

    native.codex.hold = true;
    heard(voice.mics.at(-1)!, "pense");
    await until(() => !!attendant.wait);
    await until(() => beeps() > seen);
    seen = beeps();
    attendant.sink.emit({ type: "text", text: "Pronto." });
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => view().voice.call?.state === "speaking");
    seen = beeps();
    await Bun.sleep(120);
    expect(beeps()).toBe(seen);
    voice.speeches.at(-1)!.done.resolve();
    await until(() => view().voice.call?.state === "listening");

    native.codex.hold = true;
    heard(voice.mics.at(-1)!, "outra");
    await until(() => view().voice.call?.state === "thinking");
    await until(() => beeps() > seen);
    await host.handlers.callEnd(undefined);
    await until(() => view().voice.call === undefined);
    seen = beeps();
    await Bun.sleep(120);
    expect(beeps()).toBe(seen);
  } finally {
    Object.assign(callTimings, saved);
    for (const session of native.codex.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("after a hand-off the call invites the person to go on, listens, and tells the result even while they are quiet", async () => {
  const context = await connected(await setup());
  const { native, host, view, voice, done } = context;
  try {
    const attendant = await answered(context);
    const actor = host.core.attendant!.id;
    native.codex.hold = true;
    native.claude.hold = true;
    heard(voice.mics[1]!, "corrige isso");
    await until(() => !!attendant.wait);
    host.core.askPrincipal(actor, "Corrija isso");
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => voice.speeches.length === 2);
    expect(t("call.handedOff").split("\n")).toContain(voice.speeches[1]!.text);
    expect(t("call.handedOff")).toContain("Pode continuar falando");
    voice.speeches[1]!.done.resolve();
    await until(
      () => voice.mics.length === 3 && view().voice.call?.state === "listening",
    );
    expect(voice.mics[2]!.options.untilSilence).toBe(true);

    const principal = native.claude.sessions.at(-1)!;
    await until(() => !!principal.wait);
    principal.sink.emit({ type: "text", text: "Corrigido." });
    principal.wait!.resolve({ text: "", status: "completed" });
    await until(() => attendant.prompts.length === 2);
    expect(attendant.prompts[1]).toContain("Corrigido.");
    expect(voice.mics[2]!.cancelled).toBe(true);
    attendant.wait!.resolve({ text: "", status: "cancelled" });
  } finally {
    for (const session of [...native.codex.sessions, ...native.claude.sessions])
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("a call opened from a delegate's window is about it: the state says who, work goes to it and its answer is told", async () => {
  const context = await connected(await setup());
  const { native, host, view, voice, done } = context;
  try {
    await host.handlers.pluginConnect({ id: "codex" });
    await host.handlers.setCallAgent({ engine: "codex" });
    native.claude.hold = true;
    const task = await host.core.spawn(host.core.main.id, {
      name: "Lia",
      engine: "claude",
      prompt: "Fix the parser",
    });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    const delegate = native.claude.sessions.at(-1)!;
    expect(
      await rejection(() => host.handlers.callStart({ taskId: "nobody" })),
    ).toBe(t("core.taskNotFound"));
    expect(view().voice.call).toBeUndefined();

    await host.handlers.callStart({ taskId: task.id });
    await until(() => !!view().voice.call);
    expect(view().voice.call!.task).toEqual({ id: task.id, name: "Lia" });
    expect(await rejection(() => host.handlers.callStart(undefined))).toBe(
      t("voice.onCall"),
    );
    await until(() => voice.speeches.length === 1);
    voice.speeches[0]!.done.resolve();
    await until(
      () => view().voice.call?.state === "listening" && voice.mics.length === 2,
    );
    const attendant = native.codex.sessions.at(-1)!;
    expect(attendant.options.instructions).toContain("ask_delegate");
    expect(attendant.options.instructions).toContain("Fix the parser");

    native.codex.hold = true;
    heard(voice.mics[1]!, "pede pra cobrir entrada vazia");
    await until(() => !!attendant.wait);
    host.core.askDelegate(host.core.attendant!.id, "Cubra entrada vazia");
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => voice.speeches.length === 2);
    expect(t("call.handedOffTask", { name: "Lia" }).split("\n")).toContain(
      voice.speeches[1]!.text,
    );
    voice.speeches[1]!.done.resolve();
    await until(
      () => voice.mics.length === 3 && view().voice.call?.state === "listening",
    );

    delegate.wait!.resolve({ text: "Parser ok.", status: "completed" });
    await until(() => delegate.prompts.length === 2 && !!delegate.wait);
    expect(delegate.prompts[1]).toContain("Cubra entrada vazia");
    delegate.sink.emit({ type: "text", text: "Coberto." });
    delegate.wait!.resolve({ text: "Coberto.", status: "completed" });
    await until(() => attendant.prompts.length === 2);
    expect(attendant.prompts[1]).toContain("Lia finished what you asked");
    expect(attendant.prompts[1]).toContain("Coberto.");
    attendant.wait!.resolve({ text: "", status: "cancelled" });
  } finally {
    for (const session of [...native.codex.sessions, ...native.claude.sessions])
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("Late call callbacks cannot resume an ended call", async () => {
  const context = await connected(await setup());
  const { native, host, view, voice, done } = context;
  try {
    await host.handlers.pluginConnect({ id: "codex" });
    await host.handlers.setCallAgent({ engine: "codex" });
    const gate = deferred<void>();
    const open = native.codex.open.bind(native.codex);
    let gated = true;
    native.codex.open = async (options, sink) => {
      if (gated) await gate.promise;
      return open(options, sink);
    };
    await host.handlers.callStart(undefined);
    await until(() => view().voice.call?.state === "connecting");
    await host.handlers.callEnd(undefined);
    await until(() => view().voice.call === undefined);
    expect(voice.tones[0]).toMatchObject({ name: "ring", stopped: "now" });
    expect(voice.mics[0]!.cancelled).toBe(true);
    gated = false;
    gate.resolve();
    await Bun.sleep(60);
    expect(host.core.attendant).toBeUndefined();
    expect(voice.speeches).toEqual([]);
    expect(voice.tones.map((tone) => tone.name)).toEqual(["ring", "hangup"]);

    voice.mics.length = 0;
    const attendant = await answered(context);
    voice.mics[1]!.options.onRecorded!();
    await until(() => view().voice.call?.state === "transcribing");
    await host.handlers.callEnd(undefined);
    await until(
      () => view().voice.call === undefined && voice.mics[1]!.cancelled,
    );
    voice.mics[1]!.text.resolve("too late");
    await Bun.sleep(40);
    expect(attendant.prompts).toEqual([]);

    voice.mics.length = 0;
    voice.speeches.length = 0;
    const second = await answered(context);
    native.codex.hold = true;
    heard(voice.mics[1]!, "uma pergunta");
    await until(() => !!second.wait);
    second.sink.emit({
      type: "text",
      text: "An answer nobody is on the line for.",
    });
    await host.handlers.callEnd(undefined);
    await until(() => !host.core.attendant && view().voice.call === undefined);
    expect(second.wait).toBeUndefined();
    await Bun.sleep(40);
    expect(voice.speeches).toHaveLength(1);
    expect(voice.mics).toHaveLength(2);
    expect(view().voice.call).toBeUndefined();

    native.codex.hold = false;
    voice.mics.length = 0;
    voice.speeches.length = 0;
    await answered(context);
    heard(voice.mics[1]!, "outra");
    await until(() => voice.speeches.length === 2);
    expect(voice.speeches[1]!.text).toBe("Reply codex");
    await host.handlers.callEnd(undefined);
    expect(voice.speeches[1]!.stopped).toBe(true);
    await until(() => view().voice.call === undefined);
    await Bun.sleep(40);
    expect(voice.mics).toHaveLength(2);
    expect(view().voice.call).toBeUndefined();
  } finally {
    await done();
  }
});

for (const timing of ["before silence", "during transcription"]) {
  test(`muting a call ${timing} keeps the whole utterance and plays the reply once`, async () => {
    const context = await connected(await setup());
    const { host, view, voice, done } = context;
    try {
      const attendant = await answered(context);
      const microphone = voice.mics[1]!;
      microphone.options.onSpeech!();
      microphone.options.onPiece!("O que falta");
      microphone.options.onPreview!("no programa");
      if (timing === "during transcription") microphone.options.onRecorded!();

      await host.handlers.callMute({ muted: true });
      expect(microphone.cancelled).toBe(false);
      await until(() => view().voice.call?.state === "transcribing");
      microphone.text.resolve("no projeto?");
      await until(() => voice.speeches.length === 2);
      expect(attendant.prompts).toEqual(["O que falta no projeto?"]);
      expect(voice.speeches[1]!.text).toBe("Reply codex");

      voice.speeches[1]!.done.resolve();
      await until(() => view().voice.call?.state === "listening");
      expect(view().voice.call?.muted).toBe(true);
      expect(voice.mics).toHaveLength(2);
      await host.handlers.callMute({ muted: false });
      await until(() => voice.mics.length === 3);
      expect(voice.speeches).toHaveLength(2);
    } finally {
      await done();
    }
  });
}

test("a muted call closes the microphone and still tells what arrives; a microphone that fails mutes it", async () => {
  const context = await connected(await setup());
  const { host, last, view, toasts, voice, done } = context;
  try {
    const attendant = await answered(context);
    expect(await rejection(() => host.handlers.dictationStart(undefined))).toBe(
      t("voice.onCall"),
    );
    voice.mics[1]!.options.onPreview!("fala parcial");
    expect(last("callHearing")).toBe("fala parcial");
    await host.handlers.callMute({ muted: true });
    await until(
      () => voice.mics[1]!.cancelled && view().voice.call?.muted === true,
    );
    voice.mics[1]!.options.onPreview!("prévia atrasada");
    expect(last("callHearing")).toBe("");
    host.core.askPrincipal(host.core.attendant!.id, "Diga oi");
    await until(() => voice.speeches.length === 2);
    expect(attendant.prompts[0]).toContain("Reply claude");
    voice.speeches[1]!.done.resolve();
    await until(() => view().voice.call?.state === "listening");
    await Bun.sleep(40);
    expect(voice.mics).toHaveLength(2);
    await host.handlers.callMute({ muted: false });
    await until(
      () => voice.mics.length === 3 && view().voice.call?.muted === false,
    );

    voice.broken = "no microphone here";
    await host.handlers.callInterrupt(undefined);
    await until(() => view().voice.call?.muted === true);
    expect(toasts()).toEqual([{ kind: "error", text: "no microphone here" }]);
    voice.broken = undefined;
    await host.handlers.callMute({ muted: false });
    await until(
      () => voice.mics.length === 4 && view().voice.call?.muted === false,
    );
    voice.mics[3]!.text.resolve("");
    await until(() => view().voice.call?.muted === true);
    expect(toasts().at(-1)).toEqual({
      kind: "error",
      text: t("voice.noMicrophone"),
    });
    expect(toasts()).toHaveLength(2);
    await Bun.sleep(40);
    expect(voice.mics).toHaveLength(4);

    expect(
      await rejection(() => host.handlers.pluginDisconnect({ id: "codex" })),
    ).toBe(t("host.pluginWorking", { name: "Codex" }));
    expect(
      (await host.handlers.ready(undefined)).snapshot.voice.call,
    ).toBeUndefined();
    await until(() => !host.core.attendant);
  } finally {
    await done();
  }
});

test("a capture failure during a call mutes once and unmuting opens a fresh microphone", async () => {
  const context = await connected(await setup());
  const { host, voice, view, toasts, done } = context;
  try {
    await answered(context);
    voice.mics[1]!.options.onSpeech?.();
    voice.mics[1]!.text.reject(new Error("capture lost"));
    await until(() => view().voice.call?.muted === true);
    expect(toasts()).toEqual([{ kind: "error", text: "capture lost" }]);
    await Bun.sleep(40);
    expect(voice.mics).toHaveLength(2);
    await host.handlers.callMute({ muted: false });
    await until(
      () => voice.mics.length === 3 && view().voice.call?.muted === false,
    );
    expect(view().voice.call?.muted).toBe(false);
  } finally {
    await done();
  }
});

test("a call is refused without the engine or without a folder, and ends with the reason when its attendant cannot be reached", async () => {
  const { native, host, view, toasts, voice, done } = await connected(
    await setup(),
  );
  try {
    voice.installed = false;
    voice.other = true;
    expect(await rejection(() => host.handlers.callStart(undefined))).toBe(
      t("voice.notInstalled"),
    );
    voice.installed = true;
    (host as any).isWelcomeScreen = true;
    expect(await rejection(() => host.handlers.callStart(undefined))).toBe(
      t("host.noFolder"),
    );
    (host as any).isWelcomeScreen = false;
    await Bun.sleep(40);
    expect(view().voice.call).toBeUndefined();
    expect(voice.mics).toEqual([]);

    await host.handlers.setCallAgent({ engine: "codex" });
    await host.handlers.callStart(undefined);
    await until(() => toasts().length === 1 && view().voice.call === undefined);
    expect(toasts()[0]).toEqual({
      kind: "error",
      text: t("plugins.notConnected", { name: "Codex" }),
    });
    expect(voice.tones.map((tone) => tone.name)).toEqual(["ring", "hangup"]);
    expect(voice.tones[0]!.stopped).toBe("now");
    expect(voice.speeches).toEqual([]);

    await host.handlers.pluginConnect({ id: "codex" });
    native.codex.failOpen = true;
    await host.handlers.callStart(undefined);
    await until(() => toasts().length === 2 && view().voice.call === undefined);
    expect(toasts()[1]).toEqual({ kind: "error", text: "Cannot connect" });
    expect(host.core.attendant).toBeUndefined();
    native.codex.failOpen = false;
    await host.handlers.callStart(undefined);
    await until(() => view().voice.call?.state === "speaking");
    expect(view().voice.call!.agent).toEqual({ engine: "codex" });
  } finally {
    await done();
  }
});

test("Call agent selection prefers saved settings and otherwise uses a fast model without switching the principal", async () => {
  const models = [
    {
      id: "opus",
      name: "Opus",
      efforts: ["low", "high", "max"],
      isDefault: true,
    },
    { id: "claude-haiku", name: "Haiku", efforts: ["high", "low", "medium"] },
  ];
  expect(callAgent(undefined, "claude", models)).toEqual({
    engine: "claude",
    model: "claude-haiku",
    effort: "low",
  });
  expect(callAgent(undefined, "claude", [models[0]!])).toEqual({
    engine: "claude",
    model: undefined,
    effort: "low",
  });
  expect(callAgent(undefined, "codex", [])).toEqual({
    engine: "codex",
    model: undefined,
    effort: undefined,
  });
  expect(
    callAgent({ engine: "claude", model: "opus" }, "codex", models),
  ).toEqual({ engine: "claude", model: "opus", effort: "low" });
  expect(
    callAgent(
      { engine: "claude", model: "opus", effort: "max" },
      "codex",
      models,
    ),
  ).toMatchObject({ effort: "max" });
  expect(
    callAgent(
      { engine: "claude", model: "opus", effort: "xhigh" },
      "codex",
      models,
    ),
  ).toMatchObject({ effort: "low" });
  expect(
    callAgent(
      { engine: "codex", model: "fixture", effort: "medium" },
      "codex",
      [],
    ),
  ).toMatchObject({ effort: "medium" });
  expect(callAgent({ engine: "claude" }, "codex", models)).toEqual({
    engine: "claude",
    model: "claude-haiku",
    effort: "low",
  });

  const { native, host, view, voice, done } = await connected(await setup());
  try {
    host.core.store.setPreference(
      "desktop:models:claude",
      JSON.stringify(models),
    );
    const conversation = { ...host.core.conversation };
    const sessions = native.claude.sessions.length;
    await host.handlers.callStart(undefined);
    await until(() => voice.speeches.length === 1 && !!view().voice.call);
    expect(native.claude.sessions).toHaveLength(sessions + 1);
    expect(native.claude.sessions.at(-1)!.options).toMatchObject({
      model: "claude-haiku",
      effort: "low",
      mode: "plan",
    });
    expect(view().voice.call!.agent).toEqual({
      engine: "claude",
      model: "claude-haiku",
    });
    expect(host.core.conversation).toEqual(conversation);
    expect(view().switching).toBe(false);
    await host.handlers.callEnd(undefined);
    await until(() => !host.core.attendant);

    expect(
      await rejection(() =>
        host.handlers.setCallAgent({ engine: "nope" as any }),
      ),
    ).toBe(t("cmd.chooseEngine"));
    await host.handlers.pluginConnect({ id: "codex" });
    await host.handlers.setCallAgent({
      engine: "codex",
      model: "fixture",
      effort: "high",
    });
    await host.handlers.sessionNew(undefined);
    await host.handlers.sessionOpen({ id: conversation.id });
    await until(() => view().conversation.id === conversation.id);
    await until(() => !!view().voice.callAgent);
    expect(view().voice.callAgent).toEqual({
      engine: "codex",
      model: "fixture",
      effort: "high",
    });
    await host.handlers.callStart(undefined);
    await until(() => voice.speeches.length === 2);
    expect(native.codex.sessions.at(-1)!.options).toMatchObject({
      model: "fixture",
      effort: "high",
      mode: "plan",
    });
    expect(host.core.conversation).toEqual(conversation);
    expect(native.claude.sessions).toHaveLength(sessions + 1);
  } finally {
    await done();
  }
});

test("leaving the conversation hangs up; one an older build closed on a call's agent opens on its own", async () => {
  const context = await connected(await setup());
  const { f: harness, native, host, view, voice } = context;
  try {
    await answered(context);
    const id = host.core.conversation.id;
    const actor = host.core.attendant!.id;
    native.claude.hold = true;
    const lookup = await host.core.spawn(actor, {
      engine: "claude",
      prompt: "Procure",
    });
    await until(() => !!native.claude.sessions.at(-1)?.wait);

    await host.handlers.sessionNew(undefined);
    await until(() => view().conversation.id !== id);
    expect(view().voice.call).toBeUndefined();
    expect(voice.mics[1]!.cancelled).toBe(true);
    expect(voice.tones.at(-1)!.name).toBe("hangup");
    expect(view().background).toEqual([]);
    const store = new Store(context.statePath);
    expect(store.tasks(id).find((task) => task.id === lookup.id)!.state).toBe(
      "cancelled",
    );
    const saved = store.conversation(id)!;
    store.saveConversation({ ...saved, engine: "codex" });
    store.setPreference(
      `desktop:callReplaced:${id}`,
      JSON.stringify({ engine: "claude", model: saved.model }),
    );
    store.close();
    await host.handlers.sessionOpen({ id });
    await until(() => view().conversation.id === id);
    expect(host.core.conversation.engine).toBe("claude");
    expect(
      host.core.store.preference(`desktop:callReplaced:${id}`),
    ).toBeFalsy();
    expect(host.core.messages().some((row) => row.actorId === actor)).toBe(
      false,
    );
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    setCoreLocale("pt");
    await host.shutdown();
    await harness.cleanup();
  }
});

test("the model catalogue is available to the chat and call pickers across conversations", async () => {
  const { host, native, done } = await connected(await setup());
  try {
    const opened = native.claude.sessions.length;
    const models = await host.handlers.models(undefined);
    expect(models.map((model) => model.id)).toEqual(["fixture"]);
    expect(host.snapshot().modelCatalogue).toEqual({
      engine: "claude",
      models,
    });
    expect(await host.handlers.callModels({ engine: "claude" })).toEqual(
      models,
    );
    expect(await host.handlers.callModels({ engine: "codex" })).toEqual([]);
    expect(
      await rejection(() =>
        host.handlers.callModels({ engine: "nope" as any }),
      ),
    ).toBe(t("cmd.chooseEngine"));
    await host.handlers.sessionNew(undefined);
    expect(host.snapshot().modelCatalogue).toEqual({
      engine: "claude",
      models,
    });
    expect(await host.handlers.callModels({ engine: "claude" })).toEqual(
      models,
    );
    expect(native.claude.sessions).toHaveLength(opened);
  } finally {
    await done();
  }
});

test("system notifications fire only when unfocused and enabled, and clicking focuses the window", async () => {
  const {
    f: harness,
    native,
    host,
    notifications,
    done,
  } = await connected(await setup());
  try {
    await host.handlers.submit({ text: "while focused" });
    await until(
      () => !host.core.main.busy && native.claude.sessions.length > 0,
    );
    const taskFocused = await host.core.spawn(host.core.main.id, {
      engine: "claude",
      prompt: "focused delegate",
    });
    await until(
      () =>
        host.core.tasks.find((task) => task.id === taskFocused.id)?.state ===
        "completed",
    );
    expect(notifications).toEqual([]);

    host.setFocused(false);
    host.core.notify();
    expect(notifications).toEqual([]);

    native.claude.hold = true;
    await host.handlers.submit({ text: "while unfocused" });
    await until(() => native.claude.sessions.some((session) => !!session.wait));
    const mainSession = native.claude.sessions.find(
      (session) => !!session.wait,
    )!;

    const pendingAnswer = mainSession.sink.ask({
      id: "q-1",
      title: "Qual abordagem?",
      detail: "",
      questions: [{ question: "Usar cache?", options: ["Sim", "Não"] }],
    });
    await until(() => notifications.length === 1);
    expect(notifications[0]).toEqual({
      title: "while focused",
      body: "Qual abordagem?: Usar cache?",
    });
    host.handlers.answerPermission({
      id: `${host.core.main.id}:q-1`,
      answer: { allow: true, answers: { "Usar cache?": "Sim" } },
    });
    await pendingAnswer;

    native.claude.hold = false;
    const taskUnfocused = await host.core.spawn(host.core.main.id, {
      engine: "claude",
      prompt: "Audit checkout totals\nSecond line",
    });
    await until(
      () =>
        host.core.tasks.find((task) => task.id === taskUnfocused.id)?.state ===
        "completed",
    );
    expect(notifications).toContainEqual({
      title: "while focused",
      body: `Claude Code · ${t("state.completed")}: Audit checkout totals`,
    });

    mainSession.wait!.resolve({ text: "done", status: "completed" });
    await until(() => !host.core.main.busy);
    expect(notifications.at(-1)).toEqual({
      title: "while focused",
      body: t("host.notifyTurnDone"),
    });

    const countBefore = notifications.length;
    host.handlers.setNotificationsEnabled({ enabled: false });
    expect(host.core.store.preference("desktop:notifications")).toBe("0");
    await host.handlers.submit({ text: "muted turn" });
    await until(() => !host.core.main.busy);
    expect(notifications).toHaveLength(countBefore);

    const fakeNotify = join(harness.directory, "fake-notify-send");
    const argsFile = join(harness.directory, "notify-args.txt");
    await writeFile(
      fakeNotify,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nprintf 'default\\n'\n`,
    );
    await chmod(fakeNotify, 0o755);
    let activated = 0;
    await sendNotification(
      { title: "-Title", body: "Body text" },
      { command: fakeNotify, activate: () => activated++ },
    );
    expect(activated).toBe(1);
    const recordedArgs = (await Bun.file(argsFile).text()).trim().split("\n");
    expect(recordedArgs).toContain("--action=default=CodeBun");
    expect(recordedArgs.slice(-3)).toEqual(["--", "-Title", "Body text"]);
  } finally {
    for (const session of native.claude.sessions)
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("disabling notifications in one window updates the other window's snapshot and mutes its turns", async () => {
  const first = await setup({ quiet: true });
  try {
    const second = await connected(await setup({
      quiet: true,
      statePath: first.statePath,
      workspace: async () => first.f.repo,
    }));
    try {
      expect(second.view().notificationsEnabled).toBe(true);
      first.host.handlers.setNotificationsEnabled({ enabled: false });
      expect(second.host.snapshot().notificationsEnabled).toBe(false);
      await until(() => second.view().notificationsEnabled === false);
      second.host.setFocused(false);
      await second.host.handlers.submit({ text: "Muted in the second window" });
      await until(() => !second.host.core.main.busy);
      expect(second.notifications).toEqual([]);
    } finally {
      await second.done();
    }
  } finally {
    await first.done();
  }
});

test("closing a window cancels its pending notification action and reaps the helper", async () => {
  const harness = await fixture();
  const lifetime = new AbortController();
  const executable = join(harness.directory, "notify-fixture");
  const running = Bun.file(join(harness.directory, "notify.pid"));
  await Bun.write(
    executable,
    `#!/bin/sh\nprintf '%s' "$$" > "${running.name}"\nexec sleep 60\n`,
  );
  await chmod(executable, 0o755);
  let activated = false;
  const notification = sendNotification(
    { title: "Fixture", body: "Window" },
    {
      command: executable,
      signal: lifetime.signal,
      activate: () => {
        activated = true;
      },
    },
  );
  let pid = 0;
  try {
    await until(() => {
      try {
        return !!(pid = Number(readFileSync(running.name!, "utf8")));
      } catch {
        return false;
      }
    });
    lifetime.abort();
    expect(
      await Promise.race([
        notification.then(() => "closed"),
        Bun.sleep(500).then(() => "pending"),
      ]),
    ).toBe("closed");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(activated).toBe(false);
  } finally {
    lifetime.abort();
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await notification;
    await harness.cleanup();
  }
});

test("package-rpm stages /opt/codebun, /usr/bin/codebun, .desktop, hicolor icons, AppStream metainfo.xml and spec, and reports missing rpmbuild clearly", async () => {
  const harness = await fixture();
  try {
    const buildDir = join(harness.directory, "build");
    const outDir = join(harness.directory, "rpm-out");
    const brandDir = join(harness.directory, "brand");
    const app = join(buildDir, "CodeBun");
    await mkdir(join(app, "bin"), { recursive: true });
    await writeFile(join(app, "bin/bun"), "#!/bin/sh\nexit 0\n");
    await chmod(join(app, "bin/bun"), 0o755);
    await mkdir(join(app, "Resources/app/bun"), { recursive: true });
    await writeFile(join(app, "Resources/app/bun/native.js"), "");
    await writeFile(join(app, "Resources/app.txt"), "payload");

    await mkdir(brandDir, { recursive: true });
    for (const size of ICON_SIZES) {
      await writeFile(
        join(brandDir, `codebun-icon-grafite-${size}.png`),
        `png-${size}`,
      );
    }

    const staged = await stageRpm({
      buildDir: app,
      outDir,
      brandDir,
      arch: "x64",
      releaseDate: "2026-01-01",
    });

    expect(
      await Bun.file(
        join(staged.stageRoot, "opt/codebun/Resources/app.txt"),
      ).text(),
    ).toBe("payload");
    const launcher = join(staged.stageRoot, "usr/bin/codebun");
    expect(await Bun.file(launcher).text()).toContain(
      'exec "/opt/codebun/bin/bun" "/opt/codebun/Resources/app/bun/native.js"',
    );
    expect(
      await Bun.file(join(staged.stageRoot, "opt/codebun/bin/bun")).exists(),
    ).toBe(true);
    expect((await stat(launcher)).mode & 0o111).toBeGreaterThan(0);
    const cbun = join(staged.stageRoot, "usr/bin/cbun");
    expect(await Bun.file(cbun).text()).toContain(
      'nohup /usr/bin/codebun "$@"',
    );
    expect((await stat(cbun)).mode & 0o111).toBeGreaterThan(0);

    const desktopEntry = await Bun.file(
      join(staged.stageRoot, "usr/share/applications/codebun.desktop"),
    ).text();
    expect(desktopEntry).toContain("Exec=/usr/bin/codebun %F");
    expect(desktopEntry).toContain("Icon=codebun");
    expect(desktopEntry).toContain("StartupWMClass=CodeBun");
    expect(desktopEntry).toContain("MimeType=application/x-code-workspace;");
    expect(
      await Bun.file(
        join(staged.stageRoot, "usr/share/mime/packages/codebun.xml"),
      ).text(),
    ).toContain('pattern="*.code-workspace"');

    for (const size of ICON_SIZES) {
      expect(
        await Bun.file(
          join(
            staged.stageRoot,
            `usr/share/icons/hicolor/${size}x${size}/apps/codebun.png`,
          ),
        ).text(),
      ).toBe(`png-${size}`);
    }

    const metainfo = await Bun.file(
      join(
        staged.stageRoot,
        "usr/share/metainfo/dev.codebun.desktop.metainfo.xml",
      ),
    ).text();
    expect(metainfo).toContain("<id>dev.codebun.desktop</id>");
    expect(metainfo).toContain(
      '<launchable type="desktop-id">codebun.desktop</launchable>',
    );

    const spec = await Bun.file(staged.specPath).text();
    expect(spec).toContain("Name:           codebun");
    expect(spec).toContain("BuildArch:      x86_64");
    expect(spec).toContain("/opt/codebun");
    expect(spec).toContain("/usr/bin/codebun");
    expect(spec).toContain("/usr/bin/cbun");
    expect(spec).toContain("/usr/share/applications/codebun.desktop");
    expect(spec).toContain("/usr/share/icons/hicolor/*/apps/codebun.png");
    expect(spec).toContain(
      "/usr/share/metainfo/dev.codebun.desktop.metainfo.xml",
    );

    const missingMessage = await rejection(() =>
      packageRpm({
        buildDir: app,
        outDir,
        brandDir,
        arch: "x64",
        rpmbuild: null,
      }),
    );
    expect(missingMessage).toContain("sudo dnf install rpm-build");
  } finally {
    await harness.cleanup();
  }
});

test("Speech shortens long answers, handoffs and results while the transcript retains the full text", async () => {
  const context = await connected(await setup());
  const { native, host, view, events, voice, done } = context;
  try {
    const attendant = await answered(context);
    const actor = host.core.attendant!.id;
    native.codex.hold = true;
    const third = `Terceira frase ${"bem comprida ".repeat(12)}mesmo.`;
    const long = `Primeira frase curta. Segunda frase um pouco maior que a primeira. ${third} Quarta frase.`;
    heard(voice.mics[1]!, "me explica");
    await until(() => !!attendant.wait);
    attendant.sink.emit({ type: "text", text: "Vou olhar." });
    attendant.sink.emit({
      type: "tool",
      id: "1",
      title: "get_context",
      state: "completed",
    });
    attendant.sink.emit({ type: "text", text: long });
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => voice.speeches.length === 2);
    expect(voice.speeches[1]!.text).toBe(
      "Primeira frase curta. Segunda frase um pouco maior que a primeira.",
    );
    await until(
      () =>
        callTranscript(events).filter(([role]) => role === "assistant").length === 2,
    );
    expect(callTranscript(events).map(([, text]) => text)).toEqual([
      "me explica",
      "Vou olhar.",
      long,
    ]);
    voice.speeches[1]!.done.resolve();
    await until(
      () => voice.mics.length === 3 && view().voice.call?.state === "listening",
    );

    await host.handlers.voiceSettings({ detail: "normal" });
    heard(voice.mics[2]!, "de novo");
    await until(() => !!attendant.wait);
    attendant.sink.emit({ type: "text", text: long });
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => voice.speeches.length === 3);
    expect(voice.speeches[2]!.text).toBe(long);
    voice.speeches[2]!.done.resolve();
    await until(
      () => voice.mics.length === 4 && view().voice.call?.state === "listening",
    );

    heard(voice.mics[3]!, "corrige isso");
    await until(() => !!attendant.wait);
    attendant.sink.emit({
      type: "text",
      text: "Pedi à sessão principal para corrigir, e aviso quando terminar.",
    });
    host.core.askPrincipal(actor, "Corrija isso");
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => voice.speeches.length === 4);
    expect(t("call.handedOff").split("\n")).toContain(voice.speeches[3]!.text);
    voice.speeches[3]!.done.resolve();

    await until(() => !!attendant.wait);
    expect(attendant.prompts.at(-1)).toContain("Reply claude");
    attendant.sink.emit({
      type: "text",
      text: "A sessão principal corrigiu. Os testes passam e o lint está limpo.",
    });
    attendant.wait!.resolve({ text: "", status: "completed" });
    await until(() => voice.speeches.length === 5);
    expect(voice.speeches[4]!.text).toBe("A sessão principal corrigiu.");
  } finally {
    for (const session of [...native.codex.sessions, ...native.claude.sessions])
      session.wait?.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("voice settings are preferences read through one function, the environment overriding; a sample says the phrase with the chosen voice", async () => {
  const { host, voice, done } = await connected(await setup());
  const saved = process.env.CODEBUN_TTS_VOICE;
  delete process.env.CODEBUN_TTS_VOICE;
  try {
    expect(await host.handlers.voiceSettings(undefined)).toEqual({
      speaker: 5,
      tones: true,
      toneLevel: 0.12,
      sensitivity: 0.004,
      silenceMs: 800,
      language: "auto",
      detail: "short",
    });
    expect(
      await host.handlers.voiceSettings({
        speaker: 7,
        tones: false,
        language: "es",
      }),
    ).toMatchObject({
      speaker: 7,
      tones: false,
      language: "es",
    });
    expect(host.core.store.preference("voice:speaker")).toBe("7");
    expect(
      await rejection(() =>
        host.handlers.voiceSettings({ detail: "loud" as any }),
      ),
    ).toBe(t("voice.badSetting", { name: "detail" }));
    expect(
      await rejection(() => host.handlers.voiceSettings({ bogus: 1 } as any)),
    ).toBe(t("voice.badSetting", { name: "bogus" }));
    expect(
      await rejection(() =>
        host.handlers.voiceSettings({ speed: 1.5 } as any),
      ),
    ).toBe(t("voice.badSetting", { name: "speed" }));
    expect(
      await rejection(() => host.handlers.voiceSettings({ language: "../x" })),
    ).toBe(t("voice.badSetting", { name: "language" }));
    host.core.store.setPreference("voice:speed", "1.9");
    expect(await host.handlers.voiceSettings(undefined)).not.toHaveProperty("speed");
    process.env.CODEBUN_TTS_VOICE = "3";
    expect((await host.handlers.voiceSettings(undefined)).speaker).toBe(3);
    delete process.env.CODEBUN_TTS_VOICE;
    await host.handlers.voiceSample({ speaker: 4 });
    const first = voice.speeches.at(-1)!;
    expect(first).toMatchObject({
      text: t("voice.sample"),
      language: "es",
      overrides: { speaker: 4 },
    });
    await host.handlers.voiceSample({ speaker: 99 });
    expect(first.stopped).toBe(true);
    expect(voice.speeches.at(-1)!.overrides).toEqual({
      speaker: 9,
    });
    voice.installed = false;
    expect(await rejection(() => host.handlers.voiceSample({}))).toBe(
      t("voice.notInstalled"),
    );
  } finally {
    if (saved === undefined) delete process.env.CODEBUN_TTS_VOICE;
    else process.env.CODEBUN_TTS_VOICE = saved;
    await done();
  }
});

test("call defaults choose the newest fast family and preserve explicit older choices", () => {
  const models = [
    "gpt-5.1",
    "gpt-5.1-mini",
    "gpt-5.2-mini",
    "gpt-6",
    "gpt-7-codex-mini",
  ].map((id, i) => ({ id, name: id, efforts: ["low"], isDefault: i === 0 }));
  expect(callAgent(undefined, "codex", models).model).toBe("gpt-5.2-mini");
  expect(callAgent({ engine: "codex" }, "codex", models).model).toBe(
    "gpt-5.2-mini",
  );
  expect(
    callAgent({ engine: "codex", model: "gpt-5.1-mini" }, "codex", models)
      .model,
  ).toBe("gpt-5.1-mini");
});

test("a new conversation starts on a connected agent the workspace offers, and a disconnect falls back within it", async () => {
  const { host, view, done } = await setup({
    seed: (store) => {
      store.setPreference("engine", "codex");
      store.setPreference("engine-connected:codex", "1");
      store.setPreference("engine-connected:claude", "0");
      store.setPreference("engine-connected:antigravity", "1");
    },
  });
  try {
    await host.handlers.ready(undefined);
    await host.handlers.setAvailability({
      scope: "workspace",
      availability: { agents: ["claude", "antigravity"] },
    });
    await until(() => view().availability.agents.join() === "antigravity");
    const first = view().conversation.id;
    await host.handlers.saveDraft({ text: "started", attachments: [] });
    await host.handlers.sessionNew(undefined);
    await until(() => view().conversation.id !== first);
    expect(view().conversation.engine).toBe("antigravity");
    await host.handlers.pluginConnect({ id: "claude" });
    await host.handlers.pluginDisconnect({ id: "antigravity" });
    await until(() => view().conversation.engine === "claude");
    expect(() =>
      host.handlers.setAvailability({ scope: "folder" as "session" }),
    ).toThrow();
  } finally {
    await done();
  }
});

test("@ mentions list terminals and conversations by name and read their text only when chosen", async () => {
  const shell = process.env.SHELL;
  process.env.SHELL = "/bin/sh";
  const { host, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    expect(await host.handlers.mentionSources(undefined)).toMatchObject({
      machines: expect.any(Array),
      terminals: [],
      sessions: [],
    });
    const { id } = await host.handlers.terminalOpen({ cols: 80, rows: 24 });
    host.handlers.terminalWrite({ id, inputText: "echo mention-$((40+2))\r" });
    await until(() =>
      (host.handlers.terminalAttach({ id }) as string).includes("mention-42"),
    );
    expect(
      (await host.handlers.mentionSources(undefined)).terminals.map(
        (terminal) => terminal.id,
      ),
    ).toEqual([id]);
    const terminal = await host.handlers.mentionRead({ kind: "terminal", id });
    expect(terminal).toMatchObject({ kind: "text", name: "terminal" });
    expect(terminal.kind === "text" && terminal.text).toContain("mention-42");
    expect(
      await rejection(() =>
        host.handlers.mentionRead({ kind: "session", id: "nope" }),
      ),
    ).toBe(t("mentions.sessionGone"));
    expect(
      await rejection(() =>
        host.handlers.mentionRead({ kind: "terminal", id: "nope" }),
      ),
    ).toBe(t("mentions.terminalGone"));
    const changes = await host.handlers.plugin({
      id: "git",
      name: "repositoryMention",
      input: { kind: "changes" },
    });
    expect(changes).toContain("(no changes)");
    host.handlers.terminalClose({ id });
  } finally {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
    await done();
  }
});

test("opening the app lists the connected agents that are behind, once; updating runs their updater and asks again", async () => {
  const asked: string[][] = [];
  const installed: string[][] = [];
  let behind = [
    { engine: "claude" as const, current: "1.0.0", latest: "1.2.0" },
    { engine: "codex" as const, current: "0.1.0", latest: "0.2.0" },
  ];
  let says = "Claude Code atualizado para versão 1.2.0.";
  const { host, view, toasts, done } = await setup({
    seed: (store) => store.setPreference("engine-connected:claude", "1"),
    updates: {
      available: async (list) => {
        asked.push(list);
        return behind.filter((model) => list.includes(model.engine));
      },
      install: async (list, say) => {
        installed.push(list);
        if (says) say(says);
        behind = [];
      },
    },
  });
  try {
    await host.handlers.ready(undefined);
    await until(() => view().updates.length === 1);
    expect(asked).toEqual([["claude"]]);
    expect(view().updates).toEqual([
      { engine: "claude", current: "1.0.0", latest: "1.2.0" },
    ]);
    expect(toasts().map((toast) => toast.text)).toContain(
      "Atualização disponível: Claude Code 1.2.0.",
    );
    await host.handlers.ready(undefined);
    expect(asked).toHaveLength(1);
    await host.handlers.agentUpdate({ engine: "claude" });
    expect(installed).toEqual([["claude"]]);
    expect(toasts().map((toast) => toast.text)).toContain(says);
    expect(asked).toHaveLength(2);
    await until(() => view().updates.length === 0);
    says = "";
    await host.handlers.agentUpdate(undefined);
    expect(toasts().at(-1)?.text).toBe("Nenhuma atualização encontrada.");
  } finally {
    await done();
  }
});

test("without an updater nothing is checked and an update is refused", async () => {
  const { host, view, done } = await setup({ quiet: true });
  try {
    await host.handlers.ready(undefined);
    expect(view().updates).toEqual([]);
    expect(await rejection(() => host.handlers.agentUpdate(undefined))).toBe(
      t("updates.unavailable"),
    );
  } finally {
    await done();
  }
});

test("a saved conversation keeps its active folder when the project is reopened", async () => {
  const { f: harness, host, done } = await setup({ quiet: true });
  try {
    const library = join(harness.directory, "library");
    const elsewhere = join(harness.directory, "elsewhere");
    await mkdir(library);
    await mkdir(elsewhere);
    picked = [library];
    expect(await host.handlers.projectFolderAdd(undefined)).toBe(true);
    const libraryFolder = host.core.conversation.workspace.folders.find((folder) => folder.path === library)!;
    await host.handlers.rootSelect({ id: libraryFolder.id });
    await until(() => host.core.conversation.workspace.activeRootId === libraryFolder.id);
    await host.handlers.workspaceOpen({ path: elsewhere });
    await host.handlers.workspaceOpen({ path: harness.repo });
    expect(activeRoot(host.core.conversation.workspace).id).toBe(libraryFolder.id);
  } finally {
    await done();
  }
});

test("host start: a folder argument inside a workspace file opens that folder alone", async () => {
  const {
    f: harness,
    host,
    done,
  } = await setup({
    quiet: true,
    workspace: async (harness) => {
      await writeFile(
        join(harness.directory, "team.code-workspace"),
        '{"folders":[{"path":"repo"},{"path":"other"}]}',
      );
      return harness.repo;
    },
  });
  try {
    expect(host.core.conversation.workspace.source).toBeUndefined();
    expect(host.core.conversation.workspace.folders.map((folder) => folder.path)).toEqual([harness.repo]);
  } finally {
    await done();
  }
});

test("launching from a repository subdirectory without a manifest opens the repository", async () => {
  const {
    f: harness,
    host,
    done,
  } = await setup({
    quiet: true,
    launchDirectory: async ({ repo }) => {
      const subdir = join(repo, "packages", "app");
      await mkdir(subdir, { recursive: true });
      return subdir;
    },
  });
  try {
    expect(activeRoot(host.core.conversation.workspace).path).toBe(
      await realpath(harness.repo),
    );
  } finally {
    await done();
  }
});

test("file history RPC keeps successful text saves in the authorized file scope", async () => {
  const { f: harness, host, done } = await setup({ quiet: true });
  try {
    const path = join(harness.repo, "main.txt");
    const other = join(harness.repo, "other.txt");
    const outside = join(harness.directory, "outside.txt");
    const link = join(harness.repo, "outside-link.txt");
    await writeFile(other, "other");
    await writeFile(outside, "private");
    await symlink(outside, link);
    const original = await host.handlers.fileRead({ path });
    expect(await host.handlers.fileHistoryList({ path })).toEqual([]);
    expect(await host.handlers.fileHistoryList({ path: link })).toEqual([]);
    expect(
      await rejection(() => host.handlers.fileHistoryList({ path: outside })),
    ).toBe(t("composer.invalidPath"));

    const saved = await host.handlers.plugin({
      id: "files",
      name: "fileSave",
      input: { path, text: "updated\n", expectedMtimeMs: original.mtimeMs },
    });
    await expect(
      host.handlers.plugin({
        id: "files",
        name: "fileSave",
        input: {
          path,
          text: "stale save",
          expectedMtimeMs: saved,
          expectedText: original.text,
        },
      }),
    ).rejects.toThrow();
    expect(await Bun.file(path).text()).toBe("updated\n");
    const list = await host.handlers.fileHistoryList({ path: "main.txt" });
    expect(list).toHaveLength(2);
    expect(await host.handlers.fileHistoryRead({ path, id: list[0]!.id })).toBe(
      "updated\n",
    );
    expect(await host.handlers.fileHistoryRead({ path, id: list[1]!.id })).toBe(
      original.text,
    );
    expect(
      await host.handlers.fileHistoryRead({ path: other, id: list[1]!.id }),
    ).toBeNull();
    expect(
      await host.handlers.fileHistoryRead({ path: link, id: list[1]!.id }),
    ).toBeNull();
    expect(await Bun.file(outside).text()).toBe("private");
  } finally {
    await done();
  }
});

test("the session list is pushed by id: nothing while a turn streams, a row on a change, another window's within a second", async () => {
  const { host, events, statePath, done } = await setup();
  try {
    const first = await host.handlers.ready(undefined);
    const id = host.core.conversation.id;
    expect(first.sessions).toMatchObject({ reset: true, ids: [id] });
    expect(first.sessions!.rows[0]).toMatchObject({
      id,
      current: true,
      heldElsewhere: false,
    });
    const pushed = () =>
      events
        .filter((event) => event.name === "sessions")
        .map((event) => wire(event.payload) as Events["sessions"]);
    const reads = spyOn(host.core.store, "sessionRows");

    for (let i = 0; i < 5; i++) {
      host.core.store.addMessage(id, "main", { role: "assistant", content: `part ${i}` });
      (host as any).push();
    }
    expect(pushed()).toHaveLength(0);
    expect(reads).not.toHaveBeenCalled();

    host.handlers.sessionRename({ id, title: "Renamed" });
    await until(() => pushed().length === 1);
    expect(pushed()[0]).toMatchObject({
      reset: false,
      ids: [id],
      rows: [{ id, title: "Renamed" }],
    });
    expect(reads).toHaveBeenCalledTimes(1);

    const other = new Store(statePath);
    other.saveConversation({
      ...host.core.conversation,
      id: "from-another-window",
      title: "Elsewhere",
    });
    other.close();
    await until(() => pushed().length === 2, 3_000);
    const latest = pushed()[1]!;
    expect(latest.ids).toEqual(["from-another-window", id]);
    expect(latest.rows.map((row) => row.id)).toEqual(["from-another-window"]);
    expect(JSON.stringify(latest)).not.toContain("part 4");

    const streaming = new Store(statePath);
    const version = streaming.sessionsVersion(
      host.core.conversation.workspace.id,
    );
    const readsBefore = reads.mock.calls.length;
    for (let i = 0; i < 5; i++)
      streaming.addMessage(
        "from-another-window",
        "main",
        { role: "assistant", content: `elsewhere ${i}` },
      );
    expect(streaming.sessionsVersion(host.core.conversation.workspace.id)).toBe(
      version,
    );
    await Bun.sleep(1_300);
    expect(pushed()).toHaveLength(2);
    expect(reads.mock.calls.length).toBe(readsBefore);
    streaming.setSessionStar("from-another-window", true);
    streaming.close();
    await until(() => pushed().length === 3, 3_000);
    expect(pushed()[2]!.rows).toEqual([
      expect.objectContaining({ id: "from-another-window", starred: true }),
    ]);

    const again = await host.handlers.ready(undefined);
    expect(again.sessions).toMatchObject({
      reset: true,
      ids: ["from-another-window", id],
    });
    expect(again.sessions!.rows).toHaveLength(2);
  } finally {
    await done();
  }
});

test("a session becomes available after its owning window exits without releasing its lease", async () => {
  const { host, events, done } = await setup();
  const owner = Bun.spawn([
    process.execPath,
    "-e",
    "setTimeout(() => {}, 30000)",
  ]);
  try {
    const store = host.core.store;
    store.saveConversation({ ...host.core.conversation, id: "held-elsewhere" });
    store.setPreference("lease:held-elsewhere", String(owner.pid));
    store.saveOperation("principal:held-elsewhere", { status: "running" });
    const first = await host.handlers.ready(undefined);
    expect(
      first.sessions!.rows.find((row) => row.id === "held-elsewhere"),
    ).toMatchObject({ heldElsewhere: true, state: "idle" });
    owner.kill();
    await owner.exited;
    await until(
      () =>
        events.some(
          (event) =>
            event.name === "sessions" &&
            (event.payload as Events["sessions"]).rows.some(
              (row) => row.id === "held-elsewhere" && !row.heldElsewhere && row.state === "failed",
            ),
        ),
      3500,
    );
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill();
    await owner.exited;
    await done();
  }
});

test("the model catalogue is read without a session, refreshed in the background and kept offline", async () => {
  const { host, native, view, done } = await connected(await setup());
  try {
    const listed = [
      { id: "listed-1", name: "Listed", efforts: ["low"], isDefault: true },
      { id: "listed-2", name: "Listed 2", efforts: [] },
    ];
    let reads = 0;
    let answer: () => Promise<typeof listed> = async () => listed;
    const list = ((native.claude as any).listModels = mock(
      (_cwd: string) => (reads++, answer()),
    ));
    await host.handlers.sessionNew(undefined);
    const opened = native.claude.sessions.length;
    const chosen = host.core.conversation.model;
    expect(host.core.main.session).toBeUndefined();
    await until(
      () => reads === 1 && view().modelCatalogue?.models.length === 2,
    );
    host.core.store.setPreference("desktop:models:claude", "");
    const models = await host.handlers.models(undefined);
    expect(models.map((model) => model.id)).toEqual(["listed-1", "listed-2"]);
    expect(native.claude.sessions).toHaveLength(opened);
    expect(host.core.main.session).toBeUndefined();
    expect(host.core.conversation.model).toBe(chosen);
    expect(await host.handlers.callModels({ engine: "claude" })).toEqual(
      models,
    );
    expect(reads).toBe(2);
    answer = async () => {
      throw new Error("offline");
    };
    expect(await (host as any).refreshModels(host.core, "claude", true)).toBe(
      false,
    );
    expect(reads).toBe(3);
    (host as any).catalogues = new CatalogueRefresh();
    expect(await host.handlers.callModels({ engine: "claude" })).toEqual(
      models,
    );
    expect(reads).toBe(3);
    expect(
      await host.handlers.callModels({ engine: "claude", refresh: true }),
    ).toEqual(models);
    expect(reads).toBe(4);
    expect(
      host.snapshot().modelCatalogue?.models.map((model) => model.id),
    ).toEqual(["listed-1", "listed-2"]);
    expect(list.mock.calls.every(([cwd]) => typeof cwd === "string")).toBe(
      true,
    );
    let release!: (value: typeof listed) => void;
    answer = () => new Promise((done) => (release = done));
    (host as any).catalogues = new CatalogueRefresh();
    expect(await host.handlers.models(undefined)).toEqual(models);
    await until(() => reads === 5);
    expect(native.claude.sessions).toHaveLength(opened);
    const menuRefresh = host.handlers.callModels({
      engine: "claude",
      refresh: true,
    });
    expect(await host.handlers.callModels({ engine: "claude" })).toEqual(
      models,
    );
    release([...listed, { id: "listed-3", name: "Listed 3", efforts: [] }]);
    expect((await menuRefresh).map((model) => model.id)).toEqual([
      "listed-1",
      "listed-2",
      "listed-3",
    ]);
    await until(() => view().modelCatalogue?.models.length === 3);
    expect(host.core.conversation.model).toBe(chosen);
  } finally {
    await done();
  }
});

test("an open principal session is asked for its catalogue again, without changing the chosen model", async () => {
  const { host, native, view, done } = await connected(await setup());
  try {
    const session = host.core.main.session!;
    const chosen = {
      model: host.core.conversation.model,
      selected: session.capabilities.selectedModel,
    };
    const fresh = [
      { id: "fixture", name: "Fixture", efforts: [] },
      { id: "fixture-2", name: "Fixture 2", efforts: [] },
    ];
    let reads = 0;
    session.listModels = async () => {
      reads++;
      session.capabilities.modelOptions = fresh;
      return fresh;
    };
    (host as any).catalogues = new CatalogueRefresh();
    const opened = native.claude.sessions.length;
    expect((await host.handlers.models(undefined)).map((m) => m.id)).toEqual([
      "fixture",
    ]);
    await until(() => view().modelCatalogue?.models.length === 2);
    expect(reads).toBe(1);
    expect(native.claude.sessions).toHaveLength(opened);
    expect(host.core.conversation.model).toBe(chosen.model);
    expect(session.capabilities.selectedModel).toBe(chosen.selected);
    expect(
      JSON.parse(host.core.store.preference("desktop:models:claude")!),
    ).toEqual(fresh);
  } finally {
    await done();
  }
});

test("Opening an archived session restores it to the list and deletion removes it from storage", async () => {
  const { host, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    const current = host.core.conversation.id;
    host.core.store.saveConversation({
      ...host.core.conversation,
      id: "other",
      title: "Other",
    });
    host.core.store.addMessage(
      "other",
      "main",
      { role: "assistant", content: "kept until deleted" },
    );

    host.handlers.sessionArchive({ id: "other", archived: true });
    expect(host.sessionList().find((row) => row.id === "other")).toMatchObject({
      archived: true,
    });
    await host.handlers.sessionOpen({ id: "other" });
    expect(host.core.conversation.id).toBe("other");
    expect(
      host.sessionList().find((row) => row.id === "other")?.archived,
    ).toBeUndefined();

    await host.handlers.sessionDelete({ id: "other" });
    expect(host.core.conversation.id).not.toBe("other");
    expect(host.core.store.conversation("other")).toBeUndefined();
    expect(host.core.store.transcript("other")).toEqual([]);
    await host.handlers.sessionDelete({ id: current });
    expect(host.sessionList().map((row) => row.id)).not.toContain(current);
    await expect(
      Promise.resolve().then(() =>
        host.handlers.sessionDelete({ id: "missing" }),
      ),
    ).rejects.toThrow();
  } finally {
    await done();
  }
});

test("A session that ends on a question needs you until opened, and a snoozed one comes back on opening", async () => {
  const { host, done } = await setup();
  try {
    await host.handlers.ready(undefined);
    host.core.store.saveConversation({
      ...host.core.conversation,
      id: "other",
      title: "Other",
    });
    host.core.store.addMessage("other", "main", { role: "assistant", content: "Done.\n\nShould I also change module X?" });
    const row = () => host.sessionList().find((summary) => summary.id === "other");
    expect(row()).toMatchObject({ needsYou: true });

    host.handlers.sessionSnooze({ id: "other", snoozed: true });
    expect(row()?.snoozed).toBeUndefined();
    host.core.store.addMessage("other", "main", { role: "user", content: "yes" });
    host.core.store.addMessage("other", "main", { role: "assistant", content: "Applied." });
    host.handlers.sessionSnooze({ id: "other", snoozed: true });
    expect(row()).toMatchObject({ snoozed: true });
    expect(row()?.needsYou).toBeUndefined();

    await host.handlers.sessionOpen({ id: "other" });
    expect(host.core.store.sessionRows(host.core.conversation.workspace.id).find((stored) => stored.id === "other")?.snoozed).toBe(false);
  } finally {
    await done();
  }
});

test("a drawing command sent in the chat goes to the whiteboard and anything else goes to the agent", async () => {
  const { host, native, events, last, done } = await connected(await setup());
  const requests = () => events.filter(event => event.name === "whiteboardRequest");
  const prompts = () => native.claude.sessions.flatMap(session => session.prompts);
  try {
    const conversationId = host.core.conversation.id;
    host.core.store.setSessionArchived(conversationId, true);
    await host.handlers.submit({ text: "Desenhe um fluxo de login no quadro" });
    await until(() => !!last("whiteboardRequest"));
    expect(last("whiteboardRequest")).toEqual({ conversationId, request: "um fluxo de login" });
    expect(prompts()).toEqual([]);
    expect(host.core.store.isSessionArchived(conversationId)).toBe(false);
    expect(host.core.store.userMessages(5)).toContain("Desenhe um fluxo de login no quadro");

    host.handlers.featureEnable({ id: "excalidraw", enabled: false });
    await host.handlers.submit({ text: "desenha no quadro um círculo" });
    await until(() => prompts().length === 1);
    expect(prompts()[0]).toContain("desenha no quadro um círculo");
    expect(requests()).toHaveLength(1);
  } finally {
    await done();
  }
});

test("only messages that start by asking for a drawing on the board are drawing commands", () => {
  for (const [message, request] of [
    ["desenhe no quadro um fluxo de login", "um fluxo de login"],
    ["Por favor, desenhe no Excalidraw um fluxo de login.", "um fluxo de login."],
    ["desenha a arquitetura do host no quadro.", "a arquitetura do host"],
    ["pode desenhar um círculo no quadro?", "um círculo"],
    ["Desenhe um gráfico de barras no canvas.", undefined],
    ["Draw a circle on the canvas.", undefined],
    ["desenhe no quadro um fluxo\ne depois implemente o login", undefined],
    ["esboce no quadro: três caixas ligadas", "três caixas ligadas"],
    ["Draw on the whiteboard a login flow", "a login flow"],
    ["can you sketch the release pipeline on the whiteboard?", "the release pipeline"],
    ["Implemente um botão que desenhe no canvas.", undefined],
    ["desenhe um fluxo de login", undefined],
    ["Desenhe um círculo no quadro, por favor", "um círculo"],
    ["Draw a circle on the whiteboard, please.", "a circle"],
    ["Desenhar no quadro é mais rápido que escrever?", undefined],
    ["no quadro tem um bug", undefined],
  ] as const)
    expect(readDrawingRequest(message)).toBe(request);
});

test("only an explicit call drawing command reaches the whiteboard", async () => {
  const context = await connected(await setup());
  const { host, last, voice, done } = context;
  try {
    const attendant = await answered(context);
    heard(voice.mics[1]!, "Por favor, desenhe no Excalidraw um fluxo de login.");
    await until(() => voice.mics.length === 3);
    expect(attendant.prompts).toEqual([]);
    expect(last("whiteboardRequest")).toEqual({
      request: "um fluxo de login.", conversationId: host.core.conversation.id,
    });
    heard(voice.mics[2]!, "Implemente um botão que desenhe no canvas.");
    await until(() => attendant.prompts.length === 1);
    expect(attendant.prompts[0]).toContain("Implemente um botão");
    expect(last("whiteboardRequest")?.request).toBe("um fluxo de login.");
  } finally {
    await done();
  }
});

test("the whiteboard planner reads the session context in a read-only turn on the session engine", async () => {
  const { host, native, done } = await connected(await setup());
  try {
    const shapes = [{ kind: "ellipse", x: 0, y: 0, width: 120, height: 80, label: "Entrada" }];
    const conversationId = host.core.conversation.id;
    const request = "Um círculo chamado Entrada";
    host.core.store.addMessage(conversationId, host.core.main.id, { role: "user", content: "Vamos revisar o fluxo de login" });
    native.claude.hold = true;
    const drawing = host.handlers.planWhiteboardDrawing({ conversationId, scene: [], request });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    const planner = native.claude.sessions.at(-1)!;
    expect(planner.options.readOnly).toBe(true);
    expect(planner.options.canReadWorkspace).toBe(true);
    expect(planner.prompts).toHaveLength(1);
    const plannerInput = JSON.parse(planner.prompts[0]!);
    expect(plannerInput).toMatchObject({ request, scene: [] });
    expect(plannerInput.session).toContain(host.core.conversation.workspace.name);
    expect(plannerInput.session).toContain("Vamos revisar o fluxo de login");
    planner.wait!.resolve({ text: `Segue o desenho:\n${JSON.stringify(shapes)}`, status: "completed" });
    expect(await drawing).toEqual(shapes);
    expect(await host.handlers.planWhiteboardDrawing({ conversationId: "closed", scene: [], request })).toEqual([]);
    host.handlers.featureEnable({ id: "excalidraw", enabled: false });
    expect(await host.handlers.planWhiteboardDrawing({ conversationId, scene: [], request })).toEqual([]);
  } finally {
    await done();
  }
});

test("a conversation keeps its whiteboard drawing until it is cleared or the session is deleted", async () => {
  const { host, done } = await setup();
  try {
    const { store } = host.core;
    const saveFor = (conversationId: string) =>
      host.handlers.saveWhiteboardDrawing({ conversationId, drawing: "{\"elements\":[]}" });
    await saveFor("first");
    await saveFor("second");
    expect(await host.handlers.readWhiteboardDrawing({ conversationId: "first" })).toBe("{\"elements\":[]}");
    await host.handlers.saveWhiteboardDrawing({ conversationId: "first", drawing: null });
    expect(await host.handlers.readWhiteboardDrawing({ conversationId: "first" })).toBeNull();
    store.deleteConversation("second");
    expect(await host.handlers.readWhiteboardDrawing({ conversationId: "second" })).toBeNull();
  } finally {
    await done();
  }
});

test("a drawing reply is read from its JSON root, its fenced block or the array inside prose", () => {
  const shapes = [{ kind: "rectangle", x: 0, y: 0, width: 120, height: 80 }];
  const invalid = () => "invalid drawing";
  const written = JSON.stringify(shapes);
  expect(parseDrawingReply(written, invalid)).toEqual(shapes);
  expect(parseDrawingReply(`Segue o desenho:\n${written}`, invalid)).toEqual(shapes);
  expect(parseDrawingReply(`Referência [1]\n\`\`\`json\n${written}\n\`\`\``, invalid)).toEqual(shapes);
  expect(() => parseDrawingReply(JSON.stringify({ approved: false, examples: shapes }), invalid)).toThrow("invalid drawing");
  expect(() => parseDrawingReply("Não consigo desenhar isso.", invalid)).toThrow("invalid drawing");
});

async function createOtherProject(host: Host, directory: string) {
  const path = join(directory, "other-project");
  await mkdir(path);
  const workspace = await loadWorkspace(path);
  const session: Conversation = { ...host.core.conversation, id: "other-session", workspace };
  host.core.store.saveConversation(session);
  return { path, session };
}

test("session actions target a saved session and its group in another project", async () => {
  const { host, f, done } = await setup();
  try {
    const { path, session } = await createOtherProject(host, f.directory);
    const { id } = session;
    const { store } = host.core;
    const ownGroup = host.handlers.sessionFolderCreate({ name: "Current" }) as { id: string };
    const otherGroup = store.createFolder(session.workspace.id, "Other");

    expect(() => host.handlers.sessionMove({ id, folder: ownGroup.id })).toThrow(/grupo/);
    host.handlers.sessionMove({ id, folder: otherGroup });
    host.handlers.sessionRename({ id, title: "Renamed" });
    host.handlers.setSessionStarred({ id, starred: true });
    host.handlers.sessionArchive({ id, archived: true });
    host.handlers.sessionSnooze({ id, snoozed: true });
    expect(host.handlers.projectSessions({ path })).toEqual([
      expect.objectContaining({ id, title: "Renamed", folder: otherGroup, starred: true, archived: true, snoozed: true }),
    ]);
    host.handlers.sessionMove({ id, folder: null });
    expect(store.folderOf(session.workspace.id).has(id)).toBe(false);
    await host.handlers.sessionDelete({ id });
    expect(store.conversation(id)).toBeUndefined();
  } finally {
    await done();
  }
});

test("renaming from another window saves the live conversation and deletion refuses its owner", async () => {
  const { host, f, done } = await setup();
  const { path, session } = await createOtherProject(host, f.directory);
  const otherHost = new Host({ ...host["options"], workspace: path, emit: () => {} });
  try {
    await otherHost.start();
    expect(otherHost.core.conversation.id).toBe(session.id);
    otherHost.core.conversation.effort = "high";
    host.handlers.sessionRename({ id: session.id, title: "Live title" });
    expect(otherHost.core.conversation.title).toBe("Live title");
    expect(host.core.store.conversation(session.id)).toMatchObject({ title: "Live title", effort: "high" });
    await expect(Promise.resolve(host.handlers.sessionDelete({ id: session.id }))).rejects.toThrow();
  } finally {
    await otherHost.shutdown();
    await done();
  }
});

function historicalTask(conversation: Conversation, state: Task["state"]): Task {
  return {
    id: "historical-task",
    conversationId: conversation.id,
    parentId: "main",
    engine: "codex",
    rootId: conversation.workspace.activeRootId,
    prompt: "Earlier delegated work",
    depth: 1,
    state,
    editing: false,
    generation: conversation.generation,
    createdAt: conversation.createdAt,
    updatedAt: conversation.createdAt,
  };
}

test("moving the current session starts a new one, preserves its history and opens a fresh native agent at the destination", async () => {
  const { host, native, f, done } = await connected(await setup());
  try {
    const { path, session: destination } = await createOtherProject(host, f.directory);
    const { conversation, store } = host.core;
    const { id, workspace } = conversation;
    const sourceGroup = store.createFolder(workspace.id, "Origin");
    store.moveSession(id, sourceGroup);
    store.setSessionArchived(id, true);
    store.setSessionStar(id, true);
    store.setSessionSnoozed(id, true);
    store.addMessage(id, "main", { role: "assistant", content: "History survives." });
    store.saveTask(historicalTask(conversation, "completed"));
    store.saveNative(id, `principal:${workspace.activeRootId}`, { engine: "claude", nativeId: "old-native", cwd: f.repo });

    await host.handlers.sessionMoveToProject({ id, path });
    expect(host.core.conversation).toMatchObject({ workspace: { id: workspace.id } });
    expect(host.core.conversation.id).not.toBe(id);
    const destinationStore = host.core.store;
    expect(destinationStore.conversation(id)?.workspace).toEqual(destination.workspace);
    expect(destinationStore.sessionRows(destination.workspace.id)).toContainEqual(
      expect.objectContaining({ id, folder: undefined, archived: true, starred: true, snoozed: true }),
    );
    expect(destinationStore.sessionRows(workspace.id).some((row) => row.id === id)).toBe(false);
    expect(destinationStore.native(id, `principal:${workspace.activeRootId}`, "claude")).toBeNull();

    await host.handlers.sessionOpen({ id });
    expect(host.core.tasks).toContainEqual(expect.objectContaining({ rootId: workspace.activeRootId, state: "completed" }));
    expect(host.core.messages()).toContainEqual(expect.objectContaining({ text: "History survives." }));
    await host.core.submitMessage("Continue from the history");
    expect(native.claude.sessions.at(-1)?.options).toMatchObject({ cwd: path, resume: undefined });
  } finally {
    await done();
  }
});

test("moving rejects pending work, permissions, foreign leases and missing sessions, and skips the same project", async () => {
  const { host, f, done } = await setup();
  const owner = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"]);
  try {
    const { path, session } = await createOtherProject(host, f.directory);
    const { store } = host.core;
    const move = (id = session.id) => Promise.resolve(host.handlers.sessionMoveToProject({ id, path: f.repo }));
    await host.handlers.sessionMoveToProject({ id: session.id, path });
    await expect(move("missing")).rejects.toThrow(/não encontrada/);

    const task = historicalTask(session, "unknown");
    store.saveTask(task);
    await expect(move()).rejects.toThrow(/movê-la/);
    store.saveTask({ ...task, state: "completed" });
    store.db.query("INSERT INTO pending_permissions VALUES(?,?,?)").run("pending", session.id, "{}");
    await expect(move()).rejects.toThrow(/movê-la/);
    store.clearPending("pending");
    store.setPreference(`lease:${session.id}`, String(owner.pid));
    await expect(move()).rejects.toThrow(/movê-la/);
    await expect(Promise.resolve(host.handlers.sessionDelete({ id: session.id }))).rejects.toThrow();
    expect(() => host.handlers.sessionRename({ id: session.id, title: "Held" })).toThrow(/outro processo/);
    expect(host.core.store.conversation(session.id)?.workspace).toEqual(session.workspace);
  } finally {
    owner.kill();
    await owner.exited;
    await done();
  }
});

test("timed snoozes use hours, local tomorrow morning and weeks, including expiry on cached reads", async () => {
  const { host, done } = await setup();
  const now = new Date(2026, 11, 31, 22, 20);
  try {
    setSystemTime(now);
    const id = "timed-session";
    host.core.store.saveConversation({ ...host.core.conversation, id });
    const readSession = () => host.sessionList().find((session) => session.id === id);
    const oneHourLater = new Date(2026, 11, 31, 23, 20);
    host.handlers.sessionSnooze({ id, snoozed: true, duration: "hour" });
    expect(readSession()).toMatchObject({ snoozed: true, snoozedUntil: oneHourLater.toISOString() });
    setSystemTime(oneHourLater);
    expect(readSession()).toMatchObject({ snoozed: undefined, snoozedUntil: undefined });

    setSystemTime(now);
    host.handlers.sessionSnooze({ id, snoozed: true, duration: "tomorrow" });
    expect(readSession()?.snoozedUntil).toBe(new Date(2027, 0, 1, 9).toISOString());
    host.handlers.sessionSnooze({ id, snoozed: true, duration: "week" });
    expect(readSession()?.snoozedUntil).toBe(new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString());
    host.handlers.sessionSnooze({ id, snoozed: true });
    expect(readSession()).toMatchObject({ snoozed: true, snoozedUntil: undefined });
    host.handlers.sessionSnooze({ id, snoozed: false });
    expect(readSession()?.snoozed).toBeUndefined();
  } finally {
    setSystemTime();
    await done();
  }
});

test("a running session cannot move, and a parked session is renamed through its live core", async () => {
  const { host, native, f, done } = await connected(await setup());
  try {
    const { path } = await createOtherProject(host, f.directory);
    const original = host.core;
    const { id } = original.conversation;
    native.claude.hold = true;
    await host.handlers.submit({ text: "Hold this turn" });
    await until(() => native.claude.active === 1);
    const move = () => Promise.resolve(host.handlers.sessionMoveToProject({ id, path }));
    await expect(move()).rejects.toThrow(/movê-la/);
    await host.handlers.sessionNew({ path });
    expect(host.core.conversation.id).not.toBe(id);
    original.conversation.effort = "high";
    host.handlers.sessionRename({ id, title: "Parked title" });
    expect(original.conversation.title).toBe("Parked title");
    expect(host.core.store.conversation(id)).toMatchObject({ title: "Parked title", effort: "high" });
    await expect(move()).rejects.toThrow(/movê-la/);
  } finally {
    await done();
  }
});

test("the sweep works across projects and uses the latest stored activity and all exclusions", async () => {
  const { host, done } = await setup();
  const owner = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"]);
  try {
    const { conversation, store } = host.core;
    const now = new Date("2026-04-01T12:00:00.000Z");
    const cutoff = "2026-03-02T12:00:00.000Z";
    const recent = "2026-03-02T12:00:00.001Z";
    const oldSessions = ["due", "expired", "starred", "indefinite", "timed", "live", "held", "question", "message", "activity"];
    for (const id of oldSessions)
      store.saveConversation({ ...conversation, id, workspace: { ...conversation.workspace, id: "elsewhere" }, createdAt: cutoff });
    store.saveConversation({ ...conversation, createdAt: cutoff });
    store.saveConversation({ ...conversation, id: "recent", createdAt: recent });

    setSystemTime(new Date(cutoff));
    store.addMessage("question", "main", { role: "assistant", content: "Would you like to continue?" });
    setSystemTime(new Date(recent));
    store.addMessage("message", "main", { role: "assistant", content: "Done." });
    store.db.query("INSERT INTO session_activity VALUES(?,?)").run("activity", recent);
    store.setSessionStar("starred", true);
    store.setSessionSnoozed("indefinite", true);
    store.setSessionSnoozed("timed", true, "2026-04-02T12:00:00.000Z");
    store.setSessionSnoozed("expired", true, now.toISOString());
    store.setPreference("lease:held", String(owner.pid));

    const isLive = (sessionId: string) => sessionId === conversation.id || sessionId === "live";
    expect(sweepInactiveSessions(store, isLive, now)).toBe(true);
    expect(sweepInactiveSessions(store, isLive, now)).toBe(false);
    expect(store.sessionRows("elsewhere", now).filter((session) => session.archived).map(({ id }) => id).sort())
      .toEqual(["due", "expired"]);
    expect(store.sessionRows(conversation.workspace.id, now).some((session) => session.archived)).toBe(false);
    expect(store.db.query("SELECT 1 FROM session_snooze WHERE conversation_id='expired'").get()).toBeNull();
  } finally {
    setSystemTime();
    owner.kill();
    await owner.exited;
    await done();
  }
});

function seedInactiveProjectSession(store: Store, id: string) {
  store.saveConversation({
    id, title: id, engine: "codex", mode: "auto", generation: 0,
    createdAt: "2020-01-01T00:00:00.000Z",
    workspace: { id: "elsewhere", name: "Elsewhere", folders: [], activeRootId: "" },
  });
}

test("host startup sweeps saved projects and periodic polling respects the auto-archive preference", async () => {
  const { host, view, done } = await setup({
    seed: (store) => seedInactiveProjectSession(store, "startup"),
  });
  try {
    await host.handlers.ready(undefined);
    const { store } = host.core;
    expect(view().sessionAutoArchiveDays).toBe(30);
    expect(store.isSessionArchived("startup")).toBe(true);
    store.setSessionArchived("startup", false);
    expect(sweepInactiveSessions(store, () => false, new Date())).toBe(false);
    expect(store.isSessionArchived("startup")).toBe(false);
    expect(() =>
      host.handlers.sessionSnooze({ id: "startup", snoozed: true, duration: "month" as "week" }),
    ).toThrow(/prazos/);
    expect(() => host.handlers.setSessionAutoArchiveDays({ days: 6 })).toThrow(/prazos/);
    host.handlers.setSessionAutoArchiveDays({ days: 0 });
    expect(store.preference(sessionAutoArchiveDaysKey)).toBe("0");
    await until(() => view().sessionAutoArchiveDays === 0);

    seedInactiveProjectSession(store, "periodic");
    store.setSessionSnoozed("periodic", true, "2020-02-01T00:00:00.000Z");
    const now = Date.now();
    setSystemTime(now + 120_000);
    await until(() => !store.db.query("SELECT 1 FROM session_snooze WHERE conversation_id='periodic'").get());
    expect(store.isSessionArchived("periodic")).toBe(false);

    host.handlers.setSessionAutoArchiveDays({ days: 7 });
    await until(() => view().sessionAutoArchiveDays === 7);
    setSystemTime(now + 240_000);
    await until(() => store.isSessionArchived("periodic"));
  } finally {
    setSystemTime();
    await done();
  }
});

test("session groups use the new vocabulary in both host locales", () => {
  expect(textIn("pt", "derived.noFolder")).toContain("grupo");
  expect(textIn("en", "derived.noFolder")).toContain("group");
});

async function holdSessionTurn(context: Awaited<ReturnType<typeof setup>>) {
  const { host, native } = context;
  await host.handlers.ready(undefined);
  native.claude.hold = true;
  await host.handlers.pluginConnect({ id: "claude" });
  await until(() => host.core.main.engine === "claude" && !host.core.switching);
  await host.handlers.submit({ text: "Check the session status" });
  await until(() => !!native.claude.sessions.at(-1)?.wait);
  return native.claude.sessions.at(-1)!.wait!;
}

for (const [label, failure] of [
  ["a confirmed", new Error("HTTP 503 Service Unavailable")],
  ["an uncertain", new OutcomeUnknownError("Connection dropped after dispatch")],
] as const) {
  test(`session state retains ${label} failure after closing its host`, async () => {
    const context = await setup({ quiet: true });
    const { host, f, statePath, done } = context;
    const sessionId = host.core.conversation.id;
    const turn = await holdSessionTurn(context);
    try {
      turn.reject(failure);
      await until(() => !host.core.main.busy);
      expect(host.sessionList().find((session) => session.id === sessionId)?.state).toBe("failed");
      await host.shutdown();
      const reopened = await setup({ quiet: true, statePath, workspace: async () => f.repo });
      try {
        expect(reopened.host.sessionList().find((session) => session.id === sessionId)?.state).toBe("failed");
      } finally {
        await reopened.done();
      }
    } finally {
      await done();
    }
  });
}

test("session state publishes parked failure before disposal and shows the error", async () => {
  const context = await setup({ quiet: true });
  const { host, view, last, toasts, done } = context;
  const turn = await holdSessionTurn(context);
  const parkedCore = host.core;
  const sessionId = parkedCore.conversation.id;
  try {
    await host.handlers.sessionNew(undefined);
    await until(() => view().background.some((session) => session.id === sessionId));
    turn.reject(new Error("HTTP 503 Service Unavailable"));
    await until(() => !parkedCore.main.busy);
    expect(host.sessionList().find((session) => session.id === sessionId)).toMatchObject({
      state: "failed",
      unseen: true,
    });
    await until(() => last("sessions")?.rows.some((session) => session.id === sessionId && session.state === "failed") === true);
    expect(parkedCore.closing).toBe(false);
    expect(view().background).toEqual([]);
    expect(toasts().at(-1)).toMatchObject({ kind: "error", text: expect.stringContaining("HTTP 503") });
  } finally {
    turn.resolve({ text: "", status: "cancelled" });
    await done();
  }
});

test("a parked session records another turn after its disposal timer finds it busy", async () => {
  const context = await setup({ quiet: true });
  const { host, native, toasts, done } = context;
  const firstTurn = await holdSessionTurn(context);
  const parkedCore = host.core;
  const sessionId = parkedCore.conversation.id;
  let nextTurn: ReturnType<typeof parkedCore.send> | undefined;
  try {
    await host.handlers.sessionNew(undefined);
    const parked = host["parked"].get(sessionId)!;
    const previousToastCount = toasts().length;
    firstTurn.resolve({ text: "First response", status: "completed" });
    await until(() => toasts().length === previousToastCount + 1);
    expect(toasts().at(-1)).toMatchObject({ kind: "info" });
    expect(parked.disposalTimer).toBeDefined();

    parkedCore.off("change", parked.onSessionChange);
    nextTurn = parkedCore.send("Another background turn");
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    const secondTurn = native.claude.sessions.at(-1)!.wait!;
    await until(() => parked.disposalTimer === undefined);
    parkedCore.on("change", parked.onSessionChange);
    secondTurn.reject(new Error("Second turn failed"));
    await nextTurn;

    expect(toasts()).toHaveLength(previousToastCount + 2);
    expect(toasts().at(-1)).toMatchObject({ kind: "error", text: expect.stringContaining("Second turn failed") });
    expect(host.sessionList().find((session) => session.id === sessionId)).toMatchObject({
      state: "failed",
      unseen: true,
    });
    await until(() => parkedCore.closing);
  } finally {
    firstTurn.resolve({ text: "", status: "cancelled" });
    native.claude.sessions.at(-1)?.wait?.resolve({ text: "", status: "cancelled" });
    await nextTurn?.catch(() => {});
    await done();
  }
}, 10_000);

test("session list remains available when the open database path goes missing", async () => {
  const { host, statePath, done } = await setup({ quiet: true });
  const movedPath = `${statePath}.away`;
  try {
    await rename(statePath, movedPath);
    try {
      expect(host.sessionList()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: host.core.conversation.id, current: true }),
      ]));
    } finally {
      await rename(movedPath, statePath);
    }
  } finally {
    await done();
  }
});

test("session state publishes live work in another window while keeping the session locked", async () => {
  const owner = await setup({ quiet: true });
  const { host, f, statePath } = owner;
  const sessionId = host.core.conversation.id;
  const observer = await setup({ quiet: true, statePath, workspace: async () => f.repo });
  await observer.host.handlers.ready(undefined);
  const turn = await holdSessionTurn(owner);
  try {
    expect(observer.host.sessionList().find((session) => session.id === sessionId)).toMatchObject({
      state: "running",
      heldElsewhere: true,
    });
    await until(() => observer.last("sessions")?.rows.some((session) => session.id === sessionId && session.running) === true);
    turn.reject(new Error("HTTP 503 Service Unavailable"));
    await until(() => observer.last("sessions")?.rows.some((session) => session.id === sessionId && session.state === "failed") === true);
  } finally {
    turn.resolve({ text: "", status: "cancelled" });
    await observer.done();
    await owner.done();
  }
});

test("session state cancels dictation and discards delayed transcription on switch", async () => {
  const { host, voice, events, view, done } = await setup({ quiet: true });
  try {
    await host.handlers.ready(undefined);
    await host.handlers.dictationStart(undefined);
    const recording = voice.mics[0]!;
    const stopped = host.handlers.dictationStop(undefined);
    const originalSession = host.core.conversation.id;
    host.core.store.addMessage(originalSession, "main", { role: "user", content: "Existing conversation" });
    await host.handlers.sessionNew(undefined);
    await until(() => view().conversation.id !== originalSession);
    const firstEvent = events.length;
    recording.options.onPiece?.("late chunk");
    recording.text.resolve("late transcription");
    expect(await stopped).toBeNull();
    expect(recording.cancelled).toBe(true);
    expect(events.slice(firstEvent).some((event) => event.name === "dictationTextChunk")).toBe(false);
    await until(() => view().voice.dictation === undefined);
  } finally {
    voice.mics[0]?.text.resolve("");
    await done();
  }
});

test("session state ignores corrupt drafts and recent workspace preferences", async () => {
  const { host, f, done } = await setup({ quiet: true });
  try {
    const { store, conversation } = host.core;
    for (const preference of ["{bad", "null", "[null]"]) {
      store.setPreference(`attachments:${conversation.id}`, preference);
      expect((await host.handlers.ready(undefined)).snapshot.draft.attachments).toEqual([]);
    }
    for (const preference of ["{bad", "null", "{}", "[null,1]"]) {
      store.setPreference("desktop:recent-workspaces", preference);
      expect(await host.handlers.workspaces(undefined)).toEqual([]);
    }
    store.setPreference("desktop:recent-workspaces", JSON.stringify([null, f.repo]));
    expect(await host.handlers.workspaces(undefined)).toEqual([f.repo]);
    store.setPreference("desktop:recent-workspaces", "null");
    await host.handlers.projectRemove({ path: join(f.directory, "old-project") });
    expect(store.preference("desktop:recent-workspaces")).toBe("[]");
  } finally {
    await done();
  }
});

test("switching spaces parks work behind the selected space and resumes the same agent", async () => {
  const context = await setup();
  const { native, host, f: harness, done } = context;
  try {
    await connected(context);
    const personal = await host.handlers.spaceSave({ name: "Personal", icon: "Star", color: "green" });
    const path = join(harness.directory, "personal");
    await mkdir(path);
    await host.handlers.workspaceOpen({ path });
    await host.handlers.projectMoveToSpace({ path, spaceId: personal });
    await host.handlers.spaceSelect({ id: "default" });
    native.claude.hold = true;
    const first = host.core;
    await host.handlers.submit({ text: "long work" });
    await until(() => !!native.claude.sessions.at(-1)?.wait);
    const turn = native.claude.sessions.at(-1)!;
    await host.handlers.spaceSelect({ id: personal });
    expect(host.snapshot().background).toEqual([]);
    expect(first.main.busy).toBeDefined();
    await host.handlers.spaceSelect({ id: "all" });
    expect(host.snapshot().background).toMatchObject([{ id: first.conversation.id }]);
    await host.handlers.spaceSelect({ id: "default" });
    expect(host.core).toBe(first);
    turn.wait!.resolve({ text: "done", status: "completed" });
    await until(() => !first.main.busy);
  } finally {
    await done();
  }
});

test("two windows share project assignments while their space selection and session history stay independent", async () => {
  const first = await setup();
  const second = await setup({ statePath: first.statePath });
  try {
    const work = first.host.handlers;
    const personal = second.host.handlers;
    const personalId = await work.spaceSave({ name: "Personal", icon: "Star", color: "green" });
    const personalSession = second.host.core.conversation.id;
    await personal.projectMoveToSpace({ path: second.f.repo, spaceId: personalId });
    expect(first.host.snapshot().projects.map((project) => project.path)).toEqual([first.f.repo]);
    expect(second.host.snapshot().projects.map((project) => project.path)).toEqual([second.f.repo]);
    await work.spaceSelect({ id: "all" });
    expect(first.host.snapshot().projects).toHaveLength(2);
    expect(second.host.snapshot().projectSpaces?.selectedId).toBe(personalId);
    await work.spaceSelect({ id: personalId });
    expect(first.host.core.conversation.id).not.toBe(personalSession);
    expect(second.host.core.conversation.id).toBe(personalSession);
    await work.spaceSelect({ id: "default" });
    await work.spaceSelect({ id: personalId });
    expect(second.host.core.conversation.id).toBe(personalSession);
  } finally {
    await second.done();
    await first.done();
  }
});

test("reopening a space after a restart restores the selected session even when a newer one exists", async () => {
  const harness = await fixture();
  const statePath = join(harness.directory, "state/db");
  const workspace = async () => harness.repo;
  try {
    const first = await setup({ statePath, workspace });
    const selected = first.host.core.conversation.id;
    try {
      const { handlers } = first.host;
      const spaceId = await handlers.spaceSave({ name: "Personal", icon: "Star", color: "green" });
      await handlers.projectMoveToSpace({ path: harness.repo, spaceId });
      await handlers.saveDraft({ text: "keep", attachments: [] });
      await handlers.sessionNew(undefined);
      expect(first.host.core.conversation.id).not.toBe(selected);
      await handlers.sessionOpen({ id: selected });
    } finally {
      await first.done();
    }
    const reopened = await setup({ statePath, workspace });
    try {
      expect(reopened.host.core.conversation.id).toBe(selected);
      expect(reopened.host.snapshot().draft.text).toBe("keep");
      expect(reopened.host.snapshot().projectSpaces?.spaces[1]?.name).toBe("Personal");
    } finally {
      await reopened.done();
    }
  } finally {
    await harness.cleanup();
  }
});

test("extension account login, tag changes and space restrictions reach the live desktop snapshot", async () => {
  const login = `test -n "$CLAUDE_CONFIG_DIR" || exit 1
case "$1" in
  --version) echo fixture ;;
  auth) test -f "$CLAUDE_CONFIG_DIR/signed-in" && echo '{"loggedIn":true}' || echo '{"loggedIn":false}' ;;
  "") touch "$CLAUDE_CONFIG_DIR/signed-in" ;;
  *) exec "${process.execPath}" "${join(import.meta.dir, "../../tests/fixtures/settings-native.ts")}" claude "$CLAUDE_CONFIG_DIR/log" normal "$@" ;;
esac`;
  const { host, view, done, f } = await connected(await setup({ login }));
  const oldState = process.env.CODEBUN_STATE_DIR;
  try {
    process.env.CODEBUN_STATE_DIR = f.directory;
    const terminal = await host.handlers.saveAgentAccount({ engine: "claude", tag: "Trabalho", create: true });
    const account = terminal?.engine;
    if (!account) throw new Error("Expected login terminal");
    expect(terminal.title).toContain("Trabalho");
    await until(() => view().availability.agents.includes(account));
    const entry = () => view().plugins.find(plugin => plugin.id === account);
    await until(() => entry()?.probe?.authenticated === true);
    expect(entry()).toMatchObject({ provider: "claude", accountTag: "Trabalho", name: "Claude Code · Trabalho" });
    expect(view().plugins.find(plugin => plugin.id === "claude")?.name).toBe("Claude Code");
    await host.handlers.saveAgentAccount({ engine: account, tag: "Empresa" });
    await until(() => entry()?.accountTag === "Empresa");
    const original = host.core.conversation.id;
    host.core.store.addMessage(original, host.core.main.id, { role: "user", content: "private-original-message" });
    await host.handlers.configure({ engine: account });
    await until(() => host.core.main.engine === account && !host.core.switching);
    expect(host.core.conversation.id).not.toBe(original);
    expect(host.core.store.conversation(original)?.engine).toBe("claude");
    expect(host.core.store.transcript(host.core.conversation.id).some(message => message.text === "private-original-message")).toBe(false);
    await host.handlers.setAvailability({ scope: "space", availability: { agents: [account] } });
    await until(() => view().availability.agents.join() === account);
    expect(view().availability.space?.agents).toEqual([account]);
    expect(host.plugins.connected("claude")).toBe(true);
    await expect(host.core.spawn(host.core.main.id, { engine: "claude", prompt: "blocked" })).rejects.toThrow();
  } finally {
    await done();
    if (oldState === undefined) delete process.env.CODEBUN_STATE_DIR;
    else process.env.CODEBUN_STATE_DIR = oldState;
  }
});

test("earlier messages arrive one page at a time and the flag says when nothing older is left", async () => {
  const { host, done, events } = await setup();
  try {
    const { store, conversation, main } = host.core;
    const total = principalTranscriptRowLimit + 3;
    for (let index = 0; index < total; index++)
      store.addMessage(conversation.id, main.id, { role: "assistant", content: `row ${index}` });
    const initial = await host.handlers.ready(undefined);
    expect(initial.transcript.rows).toHaveLength(principalTranscriptRowLimit);
    expect(initial.transcript.hasEarlier).toBe(true);
    const latestTranscript = () => events.findLast((event) => event.name === "transcript")?.payload;
    host.handlers.loadEarlierMessages(undefined);
    await until(() => latestTranscript()?.sequence > initial.transcript.sequence!);
    expect(latestTranscript()).toMatchObject({ reset: true, hasEarlier: false });
    expect(latestTranscript().rows).toHaveLength(total);
    expect(latestTranscript().rows[0].text).toBe("row 0");
  } finally {
    await done();
  }
});

test("an account is kept only when its sign-in starts, and removing it deletes only its own directory", async () => {
  const login = `test -n "$CLAUDE_CONFIG_DIR" || exit 1
case "$1" in
  auth) echo '{"loggedIn":false}' ;;
  *) echo fixture ;;
esac`;
  const { host, view, done, f } = await connected(await setup({ login }));
  const oldState = process.env.CODEBUN_STATE_DIR;
  try {
    process.env.CODEBUN_STATE_DIR = f.directory;
    const accountsRoot = join(f.directory, "accounts", "claude");
    const storedAccounts = () => JSON.parse(host.core.store.preference("agent-accounts") || "[]");
    const loginCommand = (host as any).options.loginCommand;
    (host as any).options.loginCommand = () => ({ command: join(f.directory, "missing-cli"), args: [] });
    await expect(host.handlers.saveAgentAccount({ engine: "claude", tag: "Orfa", create: true })).rejects.toThrow();
    expect(storedAccounts()).toEqual([]);
    expect(await readdir(accountsRoot).catch(() => [])).toEqual([]);
    (host as any).options.loginCommand = loginCommand;

    const terminal = await host.handlers.saveAgentAccount({ engine: "claude", tag: "Orfa", create: true });
    const account = terminal!.engine!;
    await until(() => view().plugins.some(plugin => plugin.id === account));
    expect(view().plugins.find(plugin => plugin.id === account)?.connected).toBe(false);
    await mkdir(join(accountsRoot, "keep"), { recursive: true });
    await expect(host.handlers.removeAgentAccount({ engine: "claude" })).rejects.toThrow();
    await until(() => !(host as any).agentLogin.isLoggingIn(account));
    const { store } = host.core;
    const { id: _, ...conversation } = host.core.conversation;
    store.saveConversation({ ...conversation, id: "elsewhere", engine: account });
    store.setPreference("lease:elsewhere", String(process.ppid));
    await expect(host.handlers.removeAgentAccount({ engine: account })).rejects.toThrow();
    store.deletePreference("lease:elsewhere");
    store.setPreference("desktop:callAgent", JSON.stringify({ engine: account }));
    await host.handlers.removeAgentAccount({ engine: account });
    expect(store.preference("desktop:callAgent")).toBeUndefined();
    expect(store.conversation("elsewhere")?.engine).toBe("claude");
    expect(storedAccounts()).toEqual([]);
    expect(await readdir(accountsRoot)).toEqual(["keep"]);
    await until(() => !view().plugins.some(plugin => plugin.id === account));
  } finally {
    await done();
    if (oldState === undefined) delete process.env.CODEBUN_STATE_DIR;
    else process.env.CODEBUN_STATE_DIR = oldState;
  }
});
