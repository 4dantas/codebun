import { expect, test } from "bun:test";
import type { AgentConnectionStatus } from "../../../src/domain/agent-connections";
import { connectionManifests } from "../../../src/adapters/engines/manifest";
import {
  extensionsOf,
  isInstalled,
  type ExtensionSources,
} from "./extensions-view";

const agent = (
  id: "codex" | "claude",
  overrides: Partial<AgentConnectionStatus>,
): AgentConnectionStatus => ({
  ...connectionManifests[id],
  connected: false,
  ...overrides,
});
const defaultSources: ExtensionSources = {
  plugins: [],
  features: {},
  manifests: [],
  descriptions: {},
  locale: "en",
};
const findExtension = (sources: Partial<ExtensionSources>, id: string) =>
  extensionsOf({ ...defaultSources, ...sources }).find(
    (extension) => extension.id === id,
  )!;
const actions = (
  install: boolean,
  uninstall: boolean,
  enable: boolean,
  disable: boolean,
) => ({
  install,
  uninstall,
  enable,
  disable,
});

test("agents: never uninstalled; install only when the CLI is missing; enable is connect", () => {
  const probe = {
    engine: "codex" as const,
    available: true,
    auth: "ChatGPT Pro",
    version: "0.1",
  };
  const checking = findExtension(
    { plugins: [agent("codex", {})] },
    "agent:codex",
  );
  expect([checking.state, checking.actions]).toEqual([
    "checking",
    actions(false, false, false, false),
  ]);

  const missing = findExtension(
    { plugins: [agent("codex", { probe: { ...probe, available: false } })] },
    "agent:codex",
  );
  expect([missing.state, missing.actions]).toEqual([
    "notInstalled",
    actions(true, false, false, false),
  ]);

  const disabled = findExtension(
    { plugins: [agent("codex", { probe })] },
    "agent:codex",
  );
  expect([
    disabled.state,
    disabled.actions,
    disabled.version,
    disabled.engine,
  ]).toEqual(["disabled", actions(false, false, true, false), "0.1", "codex"]);

  const enabled = findExtension(
    { plugins: [agent("codex", { probe, connected: true })] },
    "agent:codex",
  );
  expect([enabled.state, enabled.actions, enabled.problem]).toEqual([
    "enabled",
    actions(false, false, false, true),
    undefined,
  ]);

  const signedOut = findExtension(
    {
      plugins: [
        agent("claude", {
          connected: true,
          probe: {
            ...probe,
            engine: "claude",
            authenticated: false,
            auth: "Sign in",
          },
        }),
      ],
    },
    "agent:claude",
  );
  expect([signedOut.state, signedOut.problem, signedOut.publisher]).toEqual([
    "attention",
    "Sign in",
    "Anthropic",
  ]);

  const noLongerAvailable = findExtension(
    {
      plugins: [
        agent("codex", {
          connected: true,
          probe: { ...probe, available: false },
        }),
      ],
    },
    "agent:codex",
  );
  expect(noLongerAvailable.actions).toEqual(actions(true, false, false, true));
});

test("managed tools: uninstall only the managed copy; progress while installing; errors keep install", () => {
  const id = "tool:lightpanda";
  expect(findExtension({}, id).state).toBe("checking");
  expect(
    findExtension({ browser: { state: "absent", enabled: false } }, id).actions,
  ).toEqual(actions(true, false, false, false));

  const installing = findExtension(
    {
      browser: {
        state: "installing",
        enabled: false,
        progress: { received: 5, total: 10 },
      },
    },
    id,
  );
  expect([installing.state, installing.progress, installing.actions]).toEqual([
    "installing",
    { received: 5, total: 10 },
    actions(false, false, false, false),
  ]);

  const managed = findExtension(
    {
      browser: {
        state: "ready",
        enabled: true,
        source: "managed",
        version: "1.0",
      },
    },
    id,
  );
  expect([managed.state, managed.actions, managed.version]).toEqual([
    "enabled",
    actions(false, true, false, true),
    "1.0",
  ]);

  const onPath = findExtension(
    { codegraph: { state: "ready", enabled: false, source: "path" } },
    "tool:codegraph",
  );
  expect([onPath.state, onPath.actions]).toEqual([
    "disabled",
    actions(false, false, true, false),
  ]);

  const failed = findExtension(
    { browser: { state: "error", enabled: false, error: { code: "network" } } },
    id,
  );
  expect([failed.state, failed.actions.install, failed.problem]).toEqual([
    "notInstalled",
    true,
    "network",
  ]);

  const unsupported = findExtension(
    { browser: { state: "unsupported", enabled: false } },
    id,
  );
  expect([unsupported.state, unsupported.actions]).toEqual([
    "unsupported",
    actions(false, false, false, false),
  ]);
});

test("RTK manages installs and preserves legacy status compatibility", () => {
  const engines = {
    codex: { configured: false },
    claude: { configured: false },
    antigravity: { configured: false },
    cursor: { configured: false },
    opencode: { configured: false },
  };
  expect(
    findExtension(
      { rtk: { available: false, enabled: true, engines } },
      "tool:rtk",
    ).actions,
  ).toEqual(actions(true, false, false, false));
  const disabled = findExtension(
    { rtk: { available: true, enabled: false, engines, version: "0.43" } },
    "tool:rtk",
  );
  expect([disabled.state, disabled.actions, disabled.version]).toEqual([
    "disabled",
    actions(false, false, true, false),
    "0.43",
  ]);
  const installing = findExtension(
    { rtk: { available: false, enabled: false, state: "installing", progress: { received: 5, total: 10 }, engines } },
    "tool:rtk",
  );
  expect(installing).toMatchObject({ state: "installing", progress: { received: 5, total: 10 } });
  const managed = findExtension(
    { rtk: { available: true, enabled: true, state: "ready", source: "managed", engines } },
    "tool:rtk",
  );
  expect(managed.actions).toEqual(actions(false, true, false, true));
  const failed = findExtension(
    { rtk: { available: false, enabled: false, state: "error", error: { code: "checksum" }, engines } },
    "tool:rtk",
  );
  expect(failed).toMatchObject({ state: "notInstalled", problem: "checksum" });
});

test("features: installed means enabled; install and uninstall are the only verbs; names follow the locale", () => {
  const manifest = {
    id: "git",
    name: { pt: "Controle de versão", en: "Source control" },
    description: { pt: "a", en: "b" },
  };
  const enabled = findExtension(
    { manifests: [manifest], locale: "pt" },
    "feature:git",
  );
  expect([
    enabled.state,
    enabled.actions,
    enabled.name,
    enabled.description,
  ]).toEqual([
    "enabled",
    actions(false, true, false, false),
    "Controle de versão",
    { pt: "a", en: "b" },
  ]);
  const disabled = findExtension(
    { manifests: [manifest], features: { git: false } },
    "feature:git",
  );
  expect([disabled.state, disabled.actions]).toEqual([
    "notInstalled",
    actions(true, false, false, false),
  ]);
  expect(isInstalled(enabled) && !isInstalled(disabled)).toBe(true);

  const custom = findExtension(
    {
      manifests: [
        {
          id: "excalidraw",
          name: { pt: "Excalidraw", en: "Excalidraw" },
          publisher: "Excalidraw · MIT",
          homepage: "https://github.com/excalidraw/excalidraw",
          license: "MIT",
          version: "0.18.1",
        },
      ],
    },
    "feature:excalidraw",
  );
  expect([
    custom.publisher,
    custom.homepage,
    custom.license,
    custom.version,
  ]).toEqual([
    "Excalidraw · MIT",
    "https://github.com/excalidraw/excalidraw",
    "MIT",
    "0.18.1",
  ]);
});

test("themes: install when absent; enable when inactive; disable when active; uninstall once installed", () => {
  const id = "theme:dracula";
  for (const themes of [
    undefined,
    { active: "codebun" as const, installed: [] },
  ]) {
    const absent = findExtension({ themes }, id);
    expect([absent.state, absent.actions]).toEqual([
      "notInstalled",
      actions(true, false, false, false),
    ]);
  }
  const idle = findExtension(
    { themes: { active: "codebun", installed: ["dracula"] } },
    id,
  );
  expect([idle.state, idle.actions]).toEqual([
    "disabled",
    actions(false, true, true, false),
  ]);
  const active = findExtension(
    { themes: { active: "dracula", installed: ["dracula"] } },
    id,
  );
  expect([active.state, active.actions, active.theme?.id]).toEqual([
    "enabled",
    actions(false, true, false, true),
    "dracula",
  ]);
});

test("Solar offers the same verbs as a theme", () => {
  const id = "icons:solar";
  const absent = findExtension({}, id);
  expect([absent.state, absent.actions]).toEqual([
    "notInstalled",
    actions(true, false, false, false),
  ]);
  const idle = findExtension(
    { iconPacks: { active: "lucide", installed: ["solar"] } },
    id,
  );
  expect([idle.state, idle.actions]).toEqual([
    "disabled",
    actions(false, true, true, false),
  ]);
  const active = findExtension(
    { iconPacks: { active: "solar", installed: ["solar"] } },
    id,
  );
  expect([active.state, active.actions]).toEqual([
    "enabled",
    actions(false, true, false, true),
  ]);
});

test("order: agents, tools, features, themes and icon packs; descriptions come from the screen", () => {
  const extensions = extensionsOf({
    ...defaultSources,
    plugins: [agent("codex", {})],
    manifests: [{ id: "git", name: { pt: "Git", en: "Git" } }],
    descriptions: { "tool:rtk": { pt: "x", en: "y" } },
  });
  expect(extensions.map((extension) => extension.id)).toEqual([
    "agent:codex",
    "tool:lightpanda",
    "tool:codegraph",
    "tool:rtk",
    "feature:git",
    "theme:dracula",
    "icons:solar",
  ]);
  expect(extensions[3]!.description).toEqual({ pt: "x", en: "y" });
});
