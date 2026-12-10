import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexAdapter } from "../src/adapters/engines/codex";
import { CursorAdapter } from "../src/adapters/engines/cursor";
import { ClaudeAdapter } from "../src/adapters/engines/claude";
import { CatalogueRefresh, modelsKey } from "../src/application/models";
import type { ModelOption } from "../src/domain/types";

const createPreferences = (initial: Record<string, string> = {}) => {
  const values = new Map(Object.entries(initial));
  return {
    values,
    preference: (key: string) => values.get(key),
    setPreference: (key: string, value: string) => void values.set(key, value),
  };
};
const model = (id: string): ModelOption => ({ id, name: id, efforts: [] });
const saved = [model("saved")];

test("a refresh replaces the saved catalogue and leaves every other preference alone", async () => {
  const store = createPreferences({ [modelsKey("codex")]: JSON.stringify(saved), "engine-model-settings:codex": '{"model":"saved"}' });
  const fresh = [model("saved"), model("new-7")];
  expect(await new CatalogueRefresh().refresh("codex", store, async () => fresh)).toBe(true);
  expect(JSON.parse(store.values.get(modelsKey("codex"))!)).toEqual(fresh);
  expect(store.values.get("engine-model-settings:codex")).toBe('{"model":"saved"}');
  expect(store.values.size).toBe(2);
});

test("offline, empty or malformed answers keep the saved catalogue", async () => {
  const store = createPreferences({ [modelsKey("codex")]: JSON.stringify(saved) });
  const refresh = new CatalogueRefresh();
  const answers: Array<() => Promise<ModelOption[]>> = [
    async () => { throw new Error("offline"); },
    async () => [],
    async () => [{ id: 4 } as never, null as never],
    () => { throw new Error("sync failure"); },
  ];
  for (const list of answers) expect(await refresh.refresh("codex", store, list, true)).toBe(false);
  expect(JSON.parse(store.values.get(modelsKey("codex"))!)).toEqual(saved);
});

test("one read per engine at a time, at most one per ttl unless forced", async () => {
  let now = 0;
  const refresh = new CatalogueRefresh(1000, () => now);
  const store = createPreferences();
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  const list = async () => {
    reads++;
    await gate;
    return [model(`m-${reads}`)];
  };
  const first = refresh.refresh("codex", store, list);
  const second = refresh.refresh("codex", store, list, true);
  expect(second).toBe(first);
  release();
  expect(await first).toBe(true);
  expect(reads).toBe(1);

  expect(await refresh.refresh("codex", store, list)).toBe(false);
  expect(reads).toBe(1);
  now = 1000;
  expect(await refresh.refresh("codex", store, list)).toBe(true);
  expect(reads).toBe(2);
  expect(await refresh.refresh("codex", store, list, true)).toBe(true);
  expect(reads).toBe(3);
  expect(await refresh.refresh("cursor", store, list)).toBe(true);
  expect(reads).toBe(4);
});

test("an unchanged catalogue is not written again", async () => {
  const store = createPreferences({ [modelsKey("codex")]: JSON.stringify(saved) });
  let writes = 0;
  const counted = { ...store, setPreference: (key: string, value: string) => { writes++; store.setPreference(key, value); } };
  expect(await new CatalogueRefresh().refresh("codex", counted, async () => saved)).toBe(false);
  expect(writes).toBe(0);
});

test("a catalogue a session saved during the read is newer and stays", async () => {
  const store = createPreferences({ [modelsKey("codex")]: JSON.stringify(saved) });
  const session = JSON.stringify([model("from-session")]);
  const changed = await new CatalogueRefresh().refresh("codex", store, async () => {
    store.setPreference(modelsKey("codex"), session);
    return [model("from-refresh")];
  });
  expect(changed).toBe(false);
  expect(store.values.get(modelsKey("codex"))).toBe(session);
});

test("Codex lists its models through app-server without opening a thread", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-codex-models-"));
  try {
    const launcher = join(dir, "codex");
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/codex-native.ts"))} "$@"\n`,
    );
    await chmod(launcher, 0o755);
    const models = await new CodexAdapter(launcher).listModels(dir);
    expect(models).toEqual([
      { id: "fixture", name: "Fixture", description: undefined, efforts: [], defaultEffort: undefined, isDefault: true },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("an open Codex session reads its catalogue again and keeps the selected model listed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-codex-models-"));
  let session;
  try {
    const launcher = join(dir, "codex");
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/codex-native.ts"))} "$@"\n`,
    );
    await chmod(launcher, 0o755);
    session = await new CodexAdapter(launcher).open(
      { actorId: "native", cwd: dir, originCwd: dir, roots: [dir], mode: "code", instructions: "Fixture" },
      { emit: () => {}, ask: async () => ({ allow: false }) },
    );
    const selectedModel = { id: "gone-1", name: "Gone", efforts: ["high"] };
    session.capabilities.modelOptions = [selectedModel];
    session.capabilities.selectedModel = "gone-1";
    const fresh = await session.listModels!();
    expect(fresh.map((model) => model.id)).toEqual(["fixture", "gone-1"]);
    expect(session.capabilities.modelOptions).toBe(fresh);
    expect(session.capabilities.models).toEqual(["fixture", "gone-1"]);
    expect(session.capabilities.selectedModel).toBe("gone-1");
  } finally {
    await session?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("Cursor seeds a catalogue from its CLI list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-cursor-models-"));
  try {
    const executable = join(dir, "cursor-stand-in");
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    await writeFile(
      executable,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/cursor-acp.ts"))} ${quote(join(dir, "log"))} normal "$@"\n`,
    );
    await chmod(executable, 0o755);
    const models = await new CursorAdapter(executable).seedModels(dir);
    expect(models.map((model) => model.id)).toEqual(["auto", "cursor-focused", "cursor-long-thinking-high"]);
    expect(await new CursorAdapter(join(dir, "missing")).seedModels(dir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("Claude lists its models from a metadata process, and an open session reads them again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-claude-models-"));
  let session;
  try {
    const launcher = join(dir, "claude");
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve("tests/fixtures/claude-wire.ts"))} "$@"\n`,
    );
    await chmod(launcher, 0o755);
    const adapter = new ClaudeAdapter(launcher);
    expect((await adapter.listModels(dir)).map((model) => [model.id, model.name])).toEqual([["fixture", "Fixture"]]);
    session = await adapter.open(
      { actorId: "wire", cwd: dir, originCwd: dir, roots: [dir], mode: "code", instructions: "Fixture" },
      { emit: () => {}, ask: async () => ({ allow: true }) },
    );
    const selectedModel = { id: "gone-1", name: "Gone", efforts: [] };
    session.capabilities.modelOptions = [selectedModel];
    session.capabilities.selectedModel = "gone-1";
    const fresh = await session.listModels!();
    expect(fresh.map((model) => model.id)).toEqual(["fixture", "gone-1"]);
    expect(session.capabilities.models).toEqual(["fixture", "gone-1"]);
    expect(session.capabilities.selectedModel).toBe("gone-1");
  } finally {
    await session?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
