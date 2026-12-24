import { t } from "../src/i18n/core";
import { rtkAssetName } from "../src/adapters/rtk/installation";
import { fakeRtkRelease } from "./rtk-release-fixture";
import { createCoordinator } from "../src/composition/local-coordinator";
import { test, expect } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { fixture, fakeAdapters, until } from "./helpers";
import { fakeRtk } from "./rtk-stand-in";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { Rtk, claudeHook, filteredByDay, filteringHabitsInstruction, prefixCommandsInstruction } from "../src/adapters/rtk";
import { aggregateRtkSavings } from "../src/adapters/metrics";
import type { SessionOptions } from "../src/domain/types";

async function setup() {
  const sandbox = await fixture();
  const home = join(sandbox.directory, "home");
  await mkdir(home);
  const store = new Store(join(sandbox.directory, "state/db"));
  const executable = await fakeRtk(sandbox.directory);
  const dir = join(sandbox.directory, "state/rtk");
  const rtk = new Rtk(store, { executable, home, dir });
  const options = (): SessionOptions => ({
    actorId: "a",
    cwd: sandbox.repo,
    originCwd: sandbox.repo,
    roots: [sandbox.repo],
    mode: "code",
    instructions: "Base",
  });
  const done = async () => {
    store.close();
    await sandbox.cleanup();
  };
  return { ...sandbox, home, dir, store, executable, rtk, options, done };
}

async function configureAll(home: string, project: string) {
  await mkdir(join(home, ".claude"));
  await writeFile(
    join(home, ".claude/settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "rtk hook claude" }] },
        ],
      },
    }),
  );
  await mkdir(join(home, ".cursor"));
  await writeFile(join(home, ".cursor/hooks.json"), JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: "rtk hook cursor", matcher: "Shell" }] } }));
  await mkdir(join(home, ".codex"));
  await writeFile(join(home, ".codex/AGENTS.md"), `@${home}/.codex/RTK.md\n`);
  await mkdir(join(project, ".agents/rules"), { recursive: true });
  await writeFile(join(project, ".agents/rules/antigravity-rtk-rules.md"), "# RTK\n");
}

test("rtk is found by path with its version; a missing one or a namesake is not rtk", async () => {
  const harness = await setup();
  try {
    expect(await harness.rtk.detect()).toEqual({ executable: harness.executable, version: "9.9.9", source: "path" });
    expect(await new Rtk(harness.store, { dir: harness.dir, executable: null }).detect()).toBeUndefined();
    const namesake = join(harness.directory, "namesake");
    await writeFile(namesake, `#!/bin/sh\n[ "$1" = --version ] && echo "rtk 0.1.0" && exit 0\nexit 2\n`);
    await chmod(namesake, 0o755);
    expect(await new Rtk(harness.store, { dir: harness.dir, executable: namesake }).detect()).toBeUndefined();
    expect(await new Rtk(harness.store, { dir: harness.dir, executable: join(harness.directory, "absent") }).detect()).toBeUndefined();
  } finally {
    await harness.done();
  }
});

test("status: on by default, the preference persists, each agent's own setup is read from its files", async () => {
  const harness = await setup();
  try {
    expect(await harness.rtk.status(harness.repo)).toEqual({
      available: true,
      source: "path",
      state: "ready",
      version: "9.9.9",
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
      savings: { tokens: 1500, percent: 42 },
    });
    await configureAll(harness.home, harness.repo);
    harness.rtk.setEnabled(false);
    const status = await new Rtk(harness.store, { dir: harness.dir, executable: harness.executable, home: harness.home }).status(harness.repo);
    expect(status.enabled).toBe(false);
    expect(status.engines).toEqual({
      codex: { configured: true },
      claude: { configured: true },
      antigravity: { configured: true },
      cursor: { configured: true },
      opencode: { configured: false },
      "acp:qwen-code": { configured: false },
      "acp:kimi-code": { configured: false },
    });
    expect(await harness.rtk.configured("antigravity", harness.directory)).toBe(false);
    await rm(join(harness.repo, ".agents/rules/antigravity-rtk-rules.md"));
    expect(await harness.rtk.configured("antigravity", harness.repo)).toBe(false);
    for (const plugin of [join(harness.repo, ".agents/plugins/rtk"), join(harness.home, ".gemini/config/plugins/rtk")]) {
      await mkdir(plugin, { recursive: true });
      await writeFile(join(plugin, "hooks.json"), `{"command":"rtk hook antigravity"}`);
      expect(await harness.rtk.configured("antigravity", harness.repo)).toBe(true);
      await rm(plugin, { recursive: true });
    }
    await writeFile(join(harness.home, ".claude/settings.json"), "{ nope");
    expect(await harness.rtk.configured("claude", harness.repo)).toBe(false);
    expect(await new Rtk(harness.store, { dir: harness.dir, executable: null, home: harness.home }).status(harness.repo)).toMatchObject({
      available: false,
      version: undefined,
      savings: undefined,
    });
  } finally {
    await harness.done();
  }
});

test("daily RTK savings are requested globally and from the project cwd", async () => {
  const harness = await setup();
  try {
    await writeFile(harness.executable, `#!/bin/sh
case "$1" in
  --version) echo 'rtk 9.9.9' ;;
  rewrite) exit 0 ;;
  gain)
    echo "$*" >> "$0.calls"
    case " $* " in *" -p "*) pwd > "$0.gain-cwd" ;; esac
    echo '{"summary":{"total_saved":100,"avg_savings_pct":25},"daily":[{"date":"2026-11-10","commands":2,"input_tokens":400,"output_tokens":300,"saved_tokens":100,"savings_pct":25}]}' ;;
esac
`);
    const result = await harness.rtk.readSavings(harness.repo);
    expect(result.savings?.daily).toEqual([{ day: "2026-11-10", commands: 2, inputTokens: 400, outputTokens: 300, tokens: 100, percent: 25 }]);
    expect(result.project?.daily).toEqual(result.savings?.daily);
    expect(await readFile(harness.executable + ".calls", "utf8")).toContain("gain --all -p --daily --format json");
    expect((await readFile(harness.executable + ".gain-cwd", "utf8")).trim()).toBe(harness.repo);
  } finally { await harness.done(); }
});

test("Cursor RTK detection reads only a registered command in the global hooks file", async () => {
  const harness = await setup();
  const file = join(harness.home, ".cursor/hooks.json");
  try {
    await mkdir(join(harness.home, ".cursor"));
    for (const [content, configured] of [
      ["{broken", false],
      [JSON.stringify({ note: "rtk hook cursor" }), false],
      [JSON.stringify({ hooks: { preToolUse: [{ command: "other-tool" }] } }), false],
      [JSON.stringify({ hooks: { preToolUse: [{ command: "/fixture/bin/rtk hook cursor" }] } }), true],
      [JSON.stringify({ hooks: { preToolUse: [{ command: "~/.cursor/hooks/rtk-rewrite.sh" }] } }), true],
    ] as const) {
      await writeFile(file, content);
      expect(await harness.rtk.configured("cursor", harness.repo)).toBe(configured);
    }
    await mkdir(join(harness.repo, ".cursor"));
    await writeFile(join(harness.repo, ".cursor/hooks.json"), await readFile(file));
    await rm(file);
    expect(await harness.rtk.configured("cursor", harness.repo)).toBe(false);
  } finally { await harness.done(); }
});

test("a session gets rtk per engine: a hook for Claude, the instruction for the others, registry agents included", async () => {
  const harness = await setup();
  try {
    const claude = harness.options();
    await harness.rtk.prepare(claude, "claude");
    expect(claude).toMatchObject({ rtk: harness.executable, instructions: "Base\n\n" + filteringHabitsInstruction });
    for (const engine of ["codex", "antigravity", "cursor", "acp:example"] as const) {
      const options = harness.options();
      await harness.rtk.prepare(options, engine);
      expect(options.rtk).toBeUndefined();
      expect(options.instructions).toBe("Base\n\n" + prefixCommandsInstruction + "\n\n" + filteringHabitsInstruction);
    }
    expect(prefixCommandsInstruction.match(/rtk proxy/g)).toEqual(["rtk proxy"]);
    expect(prefixCommandsInstruction).toContain("Never wrap a command in `rtk proxy`");
  } finally {
    await harness.done();
  }
});

test("nothing is added when rtk is off or missing; an agent set up by the person gets only the habits", async () => {
  const harness = await setup();
  try {
    const each = async (rtk: Rtk, expected: () => ReturnType<typeof harness.options>) => {
      for (const engine of ["claude", "codex", "antigravity", "cursor"] as const) {
        const options = harness.options();
        await rtk.prepare(options, engine);
        expect(options).toEqual(expected());
      }
    };
    await each(new Rtk(harness.store, { dir: harness.dir, executable: null, home: harness.home }), harness.options);
    harness.rtk.setEnabled(false);
    await each(harness.rtk, harness.options);
    harness.rtk.setEnabled(true);
    await configureAll(harness.home, harness.repo);
    await each(harness.rtk, () => ({ ...harness.options(), instructions: "Base\n\n" + filteringHabitsInstruction }));
  } finally {
    await harness.done();
  }
});

test("the Claude hook rewrites a Bash command with rtk's answer and decides no permission", async () => {
  const harness = await setup();
  try {
    const hook = claudeHook(harness.executable);
    const event = (tool_name: string, tool_input: Record<string, unknown>) =>
      ({ hook_event_name: "PreToolUse", tool_name, tool_input }) as any;
    const signal = { signal: new AbortController().signal };
    expect(
      await hook(event("Bash", { command: "git status", description: "State", timeout: 5 }), "t1", signal),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { command: "rtk git status", description: "State", timeout: 5 },
      },
    });
    expect(await hook(event("Bash", { command: "echo hi" }), "t2", signal)).toEqual({});
    expect(await hook(event("Bash", { command: "rtk git status" }), "t3", signal)).toEqual({});
    expect(await hook(event("Bash", { command: "broken" }), "t4", signal)).toEqual({});
    expect(await claudeHook(join(harness.directory, "absent"))(event("Bash", { command: "git status" }), "t5", signal)).toEqual({});
    expect(await hook(event("Read", { command: "git status" }), "t6", signal)).toEqual({});
    await hook({ ...event("Bash", { command: "git status" }), cwd: harness.home }, "t7", signal);
    expect((await readFile(harness.executable + ".cwd", "utf8")).trim()).toBe(await realpath(harness.home));
  } finally {
    await harness.done();
  }
});

test("the coordinator prepares the principal and its delegates alike", async () => {
  const harness = await setup();
  const adapters = fakeAdapters();
  const core = createCoordinator(
    harness.store, await loadWorkspace(harness.repo), adapters,
    undefined, undefined, undefined, undefined, [harness.rtk],
  );
  try {
    await core.switch("claude");
    expect(adapters.claude.sessions[0]!.options.rtk).toBe(harness.executable);
    expect(adapters.claude.sessions[0]!.options.instructions).not.toContain(prefixCommandsInstruction);
    const task = await core.spawn(core.main.id, { engine: "codex", prompt: "Analyze" });
    await until(() => adapters.codex.sessions.length > 0);
    expect(adapters.codex.sessions[0]!.options.instructions).toEndWith(prefixCommandsInstruction + "\n\n" + filteringHabitsInstruction);
    await until(() => core.tasks.find((item) => item.id === task.id)?.state === "completed");
    harness.rtk.setEnabled(false);
    await core.switch("antigravity");
    expect(adapters.antigravity.sessions[0]!.options.instructions).not.toContain(prefixCommandsInstruction);
  } finally {
    await core.shutdown();
    await harness.cleanup();
  }
});

test("the official setup command per agent", async () => {
  const harness = await setup();
  try {
    expect(await harness.rtk.initCommand("claude")).toEqual([harness.executable, "init", "-g", "--auto-patch"]);
    expect(await harness.rtk.initCommand("codex")).toEqual([harness.executable, "init", "-g", "--codex"]);
    expect(await harness.rtk.initCommand("antigravity")).toEqual([harness.executable, "init", "--agent", "antigravity"]);
    expect(await harness.rtk.initCommand("cursor")).toEqual([harness.executable, "init", "-g", "--agent", "cursor"]);
    expect(new Rtk(harness.store, { dir: harness.dir, executable: null }).initCommand("claude")).rejects.toThrow("RTK");
    const calls = (await readFile(harness.executable + ".calls", "utf8")).split("\n");
    expect(calls.some((line) => line.startsWith("init"))).toBe(false);
  } finally {
    await harness.done();
  }
});

test("the filtered rate leaves out file reads, raw runs and oversized outputs, per UTC day and project", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cb-rtk-history-"));
  try {
    const path = join(directory, "history.db");
    const db = new Database(path);
    db.run(`CREATE TABLE commands (id INTEGER PRIMARY KEY, timestamp TEXT, original_cmd TEXT, rtk_cmd TEXT,
      input_tokens INTEGER, output_tokens INTEGER, saved_tokens INTEGER, savings_pct REAL, project_path TEXT)`);
    const add = (at: string, rtk: string, input: number, saved: number, project = "/p/app") =>
      db.run(
        "INSERT INTO commands (timestamp, original_cmd, rtk_cmd, input_tokens, output_tokens, saved_tokens, savings_pct, project_path) VALUES (?,?,?,?,?,?,?,?)",
        [at, rtk, rtk, input, input - saved, saved, 0, project],
      );
    add("2026-11-11T23:59:00+00:00", "rtk bun test", 1000, 900);
    add("2026-11-11T10:00:00+00:00", "rtk read src/a.ts", 5000, 0);
    add("2026-11-11T10:00:00+00:00", "rtk bypass tail -5", 800, 0);
    add("2026-11-11T10:00:00+00:00", "rtk:passthrough bun", 300, 0);
    add("2026-11-11T10:00:00+00:00", "rtk grep x", 9000, 8000);
    add("2026-11-11T10:00:00+00:00", "rtk git status", 200, 100, "/p/app/web");
    add("2026-11-11T10:00:00+00:00", "rtk git status", 400, 300, "/p/application");
    add("2026-11-12T00:00:01+00:00", "rtk ls", 100, 50);
    db.close();
    expect([...filteredByDay(path)!.values()]).toEqual([
      { day: "2026-11-11", input: 1600, saved: 1300 },
      { day: "2026-11-12", input: 100, saved: 50 },
    ]);
    expect(filteredByDay(path, "/p/app")!.get("2026-11-11")).toEqual({ day: "2026-11-11", input: 1200, saved: 1000 });
    expect(filteredByDay(join(directory, "absent.db"))).toBeUndefined();
    const window = aggregateRtkSavings({
      tokens: 1350, percent: 0,
      daily: [
        { day: "2026-11-11", commands: 8, inputTokens: 7700, outputTokens: 6400, tokens: 1300, percent: 17, filteredInputTokens: 1600, filteredSavedTokens: 1300 },
        { day: "2026-11-12", commands: 1, inputTokens: 100, outputTokens: 50, tokens: 50, percent: 50, filteredInputTokens: 100, filteredSavedTokens: 50 },
      ],
    });
    expect(Math.round(window.percent)).toBe(17);
    expect(Math.round(window.filteredPercent!)).toBe(79);
    expect(aggregateRtkSavings({ tokens: 0, percent: 0, daily: [] }).filteredPercent).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  ["linux", "x64", "x86_64-unknown-linux-musl"],
  ["linux", "arm64", "aarch64-unknown-linux-musl"],
  ["darwin", "x64", "x86_64-apple-darwin"],
  ["darwin", "arm64", "aarch64-apple-darwin"],
])("RTK OSS asset for %s/%s", (platform, arch, target) => {
  expect(rtkAssetName(platform, arch)).toBe(`rtk-oss-${target}.tar.gz`);
});

test("managed RTK validates and enables the OSS install, leaves PATH installs alone, and blocks global setup", async () => {
  const harness = await setup();
  const release = fakeRtkRelease();
  const options = { dir: harness.dir, home: harness.home, fetch: release.fetcher, platform: "linux", arch: "x64" } as const;
  const managed = new Rtk(harness.store, { ...options, executable: null });
  try {
    managed.setEnabled(false);
    expect(await managed.install()).toMatchObject({
      available: true, state: "ready", source: "managed", version: "1.3.0", enabled: true,
    });
    expect(harness.store.preference("rtk")).toBe("1");
    expect(release.requests).toEqual([release.releaseUrl, release.downloadUrl]);
    expect(await readdir(harness.dir)).toEqual(["rtk"]);
    await expect(managed.initCommand("claude")).rejects.toThrow(t("rtk.configureRequiresPath"));
    for (const engine of ["claude", "codex", "cursor", "antigravity"] as const) {
      const session = harness.options();
      await managed.prepare(session, engine);
      expect(session.rtkDirectory).toBe(harness.dir);
      if (engine === "claude") expect(session.rtk).toBe(managed.managedPath);
      else expect(session.instructions).toContain(prefixCommandsInstruction);
    }

    const pathPreferred = new Rtk(harness.store, { ...options, executable: harness.executable });
    expect(await pathPreferred.detect()).toMatchObject({ executable: harness.executable, source: "path" });
    const pathSession = harness.options();
    await pathPreferred.prepare(pathSession, "codex");
    expect(pathSession.rtkDirectory).toBeUndefined();
    await expect(pathPreferred.uninstall()).rejects.toThrow(t("extensions.pathOwned", { name: "RTK" }));
    expect(await Bun.file(managed.managedPath).exists()).toBe(true);
    expect(await managed.uninstall()).toMatchObject({ state: "absent", available: false, enabled: false });
    expect(await Bun.file(harness.executable).exists()).toBe(true);
  } finally {
    await managed.shutdown();
    await harness.done();
  }
});

test.each([
  ["checksum", { digest: "sha256:" + "0".repeat(64) }],
  ["version", { executable: '#!/bin/sh\n[ "$1" = "--version" ] && echo "rtk 1.3.0" && exit 0\nexit 1\n' }],
])("failed RTK install reports %s and preserves the disabled preference", async (code, fakeReleaseOptions) => {
  const harness = await setup();
  const release = fakeRtkRelease(fakeReleaseOptions);
  const managed = new Rtk(harness.store, {
    dir: harness.dir, home: harness.home, executable: null, platform: "linux", arch: "x64", fetch: release.fetcher,
  });
  try {
    managed.setEnabled(false);
    expect(await managed.install()).toMatchObject({ state: "error", enabled: false, error: { code } });
    expect(harness.store.preference("rtk")).toBe("0");
    expect(await readdir(harness.dir)).toEqual([]);
  } finally {
    await managed.shutdown();
    await harness.done();
  }
});

test("cancelling a streamed RTK download clears staging and leaves the preference off", async () => {
  const harness = await setup();
  const release = fakeRtkRelease({
    download: (archive) => new Response(new ReadableStream({
      start: (controller) => controller.enqueue(archive.subarray(0, 1)),
    })),
  });
  const managed = new Rtk(harness.store, {
    dir: harness.dir, home: harness.home, executable: null, platform: "linux", arch: "x64", fetch: release.fetcher,
  });
  try {
    managed.setEnabled(false);
    const installation = managed.install();
    expect(managed.install()).toBe(installation);
    const deadline = Date.now() + 2000;
    while ((await managed.status()).progress?.received !== 1 && Date.now() < deadline)
      await Bun.sleep(5);
    expect(await managed.status()).toMatchObject({ state: "installing", progress: { received: 1 } });
    await expect(managed.uninstall()).rejects.toThrow(t("extensions.cancelBeforeUninstall", { name: "RTK" }));
    expect(await managed.cancelInstallAndReadStatus()).toMatchObject({
      state: "error", enabled: false, error: { code: "cancelled" },
    });
    expect(await readdir(harness.dir)).toEqual([]);
  } finally {
    await managed.shutdown();
    await harness.done();
  }
});

test("unsupported RTK platforms do not fetch a release", async () => {
  const harness = await setup();
  const release = fakeRtkRelease();
  const managed = new Rtk(harness.store, {
    dir: harness.dir, home: harness.home, executable: null, platform: "win32", arch: "x64", fetch: release.fetcher,
  });
  try {
    expect(await managed.install()).toMatchObject({ state: "unsupported", error: { code: "unsupported" } });
    expect(release.requests).toEqual([]);
  } finally {
    await harness.done();
  }
});
