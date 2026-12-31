import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/adapters/storage/store";
import {
  readExecutionSettings,
  saveExecutionSettings,
} from "../src/application/execution-settings";
import { spacesKey } from "../src/application/project-spaces";
import {
  defaultExecutionSettings,
  listAutomaticTargets,
  resolveExecutionSettings,
  type ExecutionLayers,
  type ExecutionScope,
  type ExecutionSettings,
  type ExecutionUpdate,
} from "../src/domain/execution-settings";

let directory: string;
let store: Store;
const machines = [{ id: "machine-1", name: "Server" }];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "execution-settings-"));
  store = new Store(join(directory, "db"));
});
afterEach(() => {
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

const layers = (overrides: Partial<ExecutionLayers>): ExecutionLayers => ({
  global: {},
  space: {},
  project: {},
  conversation: {},
  ...overrides,
});

const read = (projectId = "project", conversationId = "conversation") =>
  readExecutionSettings(store, projectId, conversationId, { machines });

const update = (
  scope: ExecutionScope,
  settings: ExecutionSettings,
): ExecutionUpdate => {
  const { spaceId, projectId, conversationId } = read();
  return { scope, spaceId, projectId, conversationId, settings };
};

const save = (scope: ExecutionScope, settings: ExecutionSettings) =>
  saveExecutionSettings(store, read(), update(scope, settings));

test("unset levels resolve to the defaults", () => {
  expect(resolveExecutionSettings(layers({}))).toEqual(
    defaultExecutionSettings,
  );
});

test("the most specific level wins while nothing above locks it", () => {
  const effective = resolveExecutionSettings(
    layers({
      global: { mode: "auto", target: "local", lan: true },
      conversation: { mode: "standard", target: "machine-1" },
    }),
  );
  expect(effective).toMatchObject({
    mode: "standard",
    target: "machine-1",
    lan: true,
  });
});

test("isolation, denials and limits from above cannot be loosened", () => {
  const effective = resolveExecutionSettings(
    layers({
      global: { mode: "isolated", internet: false, cpu: 2, memoryMiB: 1024 },
      space: { live: false, diskGiB: 100 },
      project: { credentials: false },
      conversation: {
        mode: "standard",
        internet: true,
        live: true,
        credentials: true,
        cpu: 16,
        memoryMiB: 512,
        diskGiB: 200,
      },
    }),
  );
  expect(effective).toMatchObject({
    mode: "isolated",
    internet: false,
    live: false,
    credentials: false,
    cpu: 2,
    memoryMiB: 512,
    diskGiB: 100,
  });
});

test("clearing remote limits restores inheritance independently for each resource", () => {
  expect(read().effective).toMatchObject({ cpu: null, memoryMiB: null, diskGiB: null });
  store.setPreference("execution-settings:global:", '{"cpu":4,"memoryMiB":4096,"diskGiB":20}');
  save("project", { cpu: 2, internet: false });
  saveExecutionSettings(store, read(), { ...update("global", {}), field: "memoryMiB" });
  expect(read().effective).toMatchObject({ cpu: 2, memoryMiB: null, diskGiB: 20 });
  saveExecutionSettings(store, read(), { ...update("project", {}), field: "cpu" });
  expect(read().effective.cpu).toBe(4);
  saveExecutionSettings(store, read(), { ...update("global", {}), field: "cpu" });
  expect(read().effective).toMatchObject({ cpu: null, diskGiB: 20, internet: false });
});

test("the largest explicit CPU limit is honoured", () => {
  expect(resolveExecutionSettings(layers({ project: { cpu: 32 } })).cpu).toBe(
    32,
  );
});

test("saved space and conversation restrictions remain readable until the project switches", () => {
  store.setPreference(
    spacesKey,
    JSON.stringify({
      spaces: ["default", "work"].map((id) => ({
        id,
        name: id,
        icon: "Layers",
        color: "accent",
      })),
      membership: { project: "work" },
    }),
  );
  save("global", { cpu: 8 });
  store.setPreference("execution-settings:space:work", '{"lan":true,"cpu":2}');
  save("project", { mode: "auto", diskGiB: 40 });
  store.setPreference(
    "execution-settings:conversation:conversation",
    '{"target":"machine-1"}',
  );
  save("project", { mode: "isolated" });

  expect(read()).toMatchObject({
    spaceId: "work",
    global: { cpu: 8 },
    space: { lan: true },
    project: { mode: "isolated" },
    conversation: { target: "machine-1" },
    effective: {
      cpu: 2,
      lan: true,
      mode: "isolated",
      diskGiB: null,
      target: "machine-1",
    },
    machines,
  });
  saveExecutionSettings(store, read(), {
    ...update("project", {}),
    useProjectPolicy: true,
  });
  expect(read().effective).toMatchObject({
    cpu: 8,
    lan: false,
    target: "auto",
    mode: "isolated",
  });
  expect(read("project", "another").effective).toEqual(read().effective);
  expect(store.preference("execution-settings:space:work")).toBe(
    '{"lan":true,"cpu":2}',
  );
  expect(store.preference("execution-settings:conversation:conversation")).toBe(
    '{"target":"machine-1"}',
  );
  expect(read("other", "another")).toMatchObject({
    spaceId: "default",
    global: { cpu: 8 },
    space: {},
    project: {},
    conversation: {},
  });
});

test("switching to project policy is explicit and leaves other projects protected", () => {
  store.setPreference(
    "execution-settings:space:default",
    '{"mode":"isolated"}',
  );
  const current = read();
  const change = { ...update("project", {}), useProjectPolicy: true };
  for (const request of [
    { ...change, scope: "global" as const },
    { ...change, projectId: "other" },
    { ...change, field: "cpu" as const },
    { ...change, settings: { mode: "standard" as const } },
  ])
    expect(() => saveExecutionSettings(store, current, request)).toThrow();
  expect(read().effective.mode).toBe("isolated");
  saveExecutionSettings(store, current, change);
  save("project", { cpu: 2 });
  expect(read("project", "another").effective).toMatchObject({
    mode: "auto",
    cpu: 2,
  });
  expect(read("other", "other-session").effective.mode).toBe("isolated");
});

test("invalid fields, scopes and owners are refused without writing", () => {
  const invalid: unknown[] = [
    null,
    [],
    { cpu: 0 },
    { cpu: 33 },
    { cpu: 1.5 },
    { cpu: "4" },
    { memoryMiB: 511 },
    { memoryMiB: 65537 },
    { diskGiB: 0 },
    { diskGiB: 513 },
    { mode: "vm" },
    { target: "" },
    { target: "unknown-machine" },
    { internet: 1 },
    { lan: null },
    { gpu: true },
    { toString: true },
  ];
  for (const settings of invalid)
    expect(() => save("project", settings as ExecutionSettings)).toThrow();
  const current = read();
  const valid = update("project", {});
  for (const request of [
    { ...valid, scope: "conversation" as ExecutionScope },
    { ...valid, scope: "team" as ExecutionScope },
    { ...valid, spaceId: "other" },
    { ...valid, projectId: "other" },
    { ...valid, conversationId: "other" },
  ])
    expect(() => saveExecutionSettings(store, current, request)).toThrow();
  expect(read().project).toEqual({});
});

test("legacy virtual targets stay readable but cannot be added as remote machines", () => {
  const target = "virtual-1";
  const snapshot = () =>
    readExecutionSettings(store, "project", "conversation", {
      machines: [
        { id: target, name: "Sandbox", kind: "virtual" },
      ],
    });
  for (const settings of [{ target }, { remoteTargets: [target] }])
    expect(() => saveExecutionSettings(store, snapshot(), update("project", settings))).toThrow();
  store.setPreference("execution-settings:project:project", JSON.stringify({ mode: "isolated", target }));
  expect(snapshot().project.target).toBe(target);
  expect(snapshot().effective.mode).toBe("isolated");
});

test("a saved machine that disappeared stays selected and can be saved again", () => {
  save("project", { target: "machine-1" });
  const current = readExecutionSettings(store, "project", "conversation", { machines: [] });
  expect(current.effective.target).toBe("machine-1");
  saveExecutionSettings(
    store,
    current,
    update("project", { target: "machine-1", cpu: 2 }),
  );
  expect(read().project).toEqual({ target: "machine-1", cpu: 2 });
});

test("corrupted settings are reported instead of falling back to standard execution", () => {
  for (const saved of ["", "{", "null", '{"mode":"sealed"}']) {
    store.setPreference("execution-settings:global:", saved);
    expect(() => read()).toThrow(
      "Corrupted execution settings at global level",
    );
  }
});

test("corrupt space membership cannot bypass isolation", () => {
  store.setPreference(
    "execution-settings:space:default",
    '{"mode":"isolated"}',
  );
  for (const invalid of [
    "broken",
    JSON.stringify({
      spaces: [{ id: "default", name: "", color: "accent", icon: "Layers" }],
      membership: { project: "missing" },
    }),
  ]) {
    store.setPreference(spacesKey, invalid);
    expect(() => read()).toThrow("Invalid project space");
  }
});

test("editing a field with a stale snapshot preserves newer denials", () => {
  const stale = update("project", { cpu: 8 });
  save("project", { internet: false });
  saveExecutionSettings(store, read(), { ...stale, field: "cpu" });
  expect(read().project).toEqual({ internet: false, cpu: 8 });
  saveExecutionSettings(store, read(), {
    ...stale,
    field: "cpu",
    settings: {},
  });
  expect(read().project).toEqual({ internet: false });
});

test("existing automatic profiles use per-task isolation until the hybrid rule is enabled", () => {
  store.setPreference(
    "execution-settings:global:",
    '{"mode":"auto","target":"local"}',
  );
  expect(read().effective.isolateDelegates).toBe(false);
  saveExecutionSettings(store, read(), {
    ...update("global", { isolateDelegates: true }),
    field: "isolateDelegates",
  });
  saveExecutionSettings(
    store,
    read(),
    update("project", { isolateDelegates: false }),
  );
  expect(read().effective).toMatchObject({
    mode: "auto",
    target: "local",
    isolateDelegates: true,
  });
});

test("space settings follow project membership and reset independently", () => {
  const assignSpace = (spaceId: string) =>
    store.setPreference(
      spacesKey,
      JSON.stringify({
        spaces: ["default", "work"].map((id) => ({
          id,
          name: id,
          icon: "Layers",
          color: "accent",
        })),
        membership: { project: spaceId, teammate: "work" },
      }),
    );
  assignSpace("work");
  save("global", { mode: "auto", cpu: 4, internet: false });
  save("space", { mode: "isolated", target: "machine-1", live: false, cpu: 2 });
  save("project", { mode: "standard", target: "local", cpu: 8, live: true });
  expect(read().effective).toMatchObject({
    mode: "isolated",
    target: "local",
    cpu: 2,
    live: false,
    internet: false,
  });
  expect(read("teammate").effective.target).toBe("machine-1");
  expect(read("other").effective.mode).toBe("auto");
  const stale = update("space", {});
  assignSpace("default");
  expect(() => saveExecutionSettings(store, read(), stale)).toThrow("spaceId");
  expect(read().effective).toMatchObject({
    mode: "auto",
    live: true,
    cpu: 4,
  });
  assignSpace("work");
  saveExecutionSettings(store, read(), {
    ...update("space", {}),
    field: "live",
  });
  expect(read().effective.live).toBe(true);
  expect(read("teammate").effective.cpu).toBe(2);
  save("space", {});
  expect(read("teammate").effective.mode).toBe("auto");
  expect(read().project.target).toBe("local");
  expect(read().global.internet).toBe(false);
});

test("a project can rejoin space rules without reviving older conversation rules", () => {
  store.setPreference("execution-project-policy:project", "1");
  store.setPreference(
    "execution-settings:space:default",
    '{"mode":"isolated"}',
  );
  store.setPreference(
    "execution-settings:conversation:conversation",
    '{"live":false}',
  );
  expect(read().ignoresSpaceRules).toBe(true);
  expect(read().effective.mode).toBe("auto");
  save("space", { mode: "isolated", cpu: 2 });
  expect(read().effective.cpu).toBeNull();
  expect(read("other").effective.cpu).toBe(2);
  saveExecutionSettings(store, read(), {
    ...update("project", {}),
    useSpacePolicy: true,
  });
  expect(read().effective).toMatchObject({
    mode: "isolated",
    live: true,
    cpu: 2,
  });
  expect(store.preference("execution-settings:conversation:conversation")).toBe(
    '{"live":false}',
  );
});

test("browser choices never authorize sending project files, including after changing modes", () => {
  store.setPreference("execution-settings:project:project", '{"mode":"standard","target":"machine-1"}');
  expect(read().effective.remoteTargets).toEqual([]);
  save("project", { mode: "auto", target: "machine-1" });
  expect(read().effective.remoteTargets).toEqual([]);
  expect(read().project.target).toBe("machine-1");
  store.setPreference("execution-settings:project:project", '{"mode":"isolated","target":"machine-1"}');
  expect(read().effective.remoteTargets).toEqual(["machine-1"]);
});

test("a saved destination is adopted with the mode that older levels resolved together", () => {
  const savedLevels = (global: object, project: object) => {
    store.setPreference("execution-settings:global:", JSON.stringify(global));
    store.setPreference("execution-settings:project:project", JSON.stringify(project));
    return read().effective;
  };
  expect(savedLevels({ mode: "isolated", target: "machine-1" }, { mode: "isolated", target: "local" }))
    .toMatchObject({ mode: "isolated", remoteTargets: [] });
  expect(savedLevels({ mode: "auto", target: "machine-1" }, { mode: "auto", target: "local" }).remoteTargets)
    .toEqual([]);
  expect(savedLevels({ mode: "isolated", target: "machine-1" }, { target: "machine-2" }).remoteTargets)
    .toEqual(["machine-2"]);
  expect(savedLevels({ mode: "isolated" }, { target: "machine-1" }).remoteTargets).toEqual(["machine-1"]);
  expect(savedLevels({ mode: "isolated", target: "machine-1" }, { mode: "standard" }))
    .toMatchObject({ mode: "isolated", remoteTargets: ["machine-1"] });
  expect(savedLevels({ target: "machine-1" }, { cpu: 2 }).remoteTargets).toEqual([]);
});

test("a mode chosen after the update never turns an older browser choice into a destination", () => {
  store.setPreference("execution-settings:project:project", '{"target":"machine-1"}');
  save("global", { mode: "isolated" });
  expect(store.preference("execution-settings:global:")).toBe('{"mode":"isolated","browserTarget":null}');
  expect(read().effective).toMatchObject({ mode: "isolated", remoteTargets: [], target: "machine-1" });
  expect(read().global).toEqual({ mode: "isolated" });
});

test("only selected machines are inherited and an empty list keeps agents here", () => {
  save("global", { remoteTargets: ["machine-1"] });
  expect(read().effective.remoteTargets).toEqual(["machine-1"]);
  save("project", { remoteTargets: [] });
  expect(read().effective.remoteTargets).toEqual([]);
  for (const target of ["auto", "local", "unknown", "../machine-1"])
    expect(() => save("project", { remoteTargets: [target] })).toThrow();
  expect(() => save("project", { remoteTargets: ["machine-1", "machine-1"] })).toThrow();
  save("project", {});
  expect(read().effective.remoteTargets).toEqual(["machine-1"]);
});

test("on-demand machines leave automatic placement in Hybrid and keep taking work in Dedicated", () => {
  save("global", { remoteTargets: ["machine-1"], onDemandTargets: ["machine-1"] });
  const hybrid = read().effective;
  expect(hybrid.onDemandTargets).toEqual(["machine-1"]);
  expect(listAutomaticTargets(hybrid)).toEqual([]);
  expect(listAutomaticTargets({ ...hybrid, mode: "isolated" })).toEqual(["machine-1"]);
  save("project", { onDemandTargets: [] });
  expect(listAutomaticTargets(read().effective)).toEqual(["machine-1"]);
  for (const target of ["auto", "unknown"])
    expect(() => save("project", { onDemandTargets: [target] })).toThrow();
  expect(resolveExecutionSettings(layers({})).onDemandTargets).toEqual([]);
});

test("space updates require a project with a space owner", () => {
  for (const owners of [
    { spaceId: "" },
    { projectId: "machine" },
    { projectId: "" },
  ]) {
    const current = { ...read(), ...owners };
    const request = { ...update("space", { cpu: 1 }), ...owners };
    expect(() => saveExecutionSettings(store, current, request)).toThrow(
      "scope",
    );
  }
  expect(store.preference("execution-settings:space:")).toBeUndefined();
});
