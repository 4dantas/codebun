import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Child, HostContext } from "../api/host";
import make from "./host";
import type { Diagnostic, Notices, ServerState } from "./shared";

const idleMs = 2 * 60_000;
const path = "/synthetic/a.ts";
const encoder = new TextEncoder();

class FakeChild implements Child {
  sent: { id?: number; method?: string; params?: any }[] = [];
  killed = 0;
  private data = (_chunk: Uint8Array) => {};
  private exit = (_code: number | null, _stderr: string) => {};

  write(chunk: string | Uint8Array) {
    const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    this.sent.push(JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)));
  }
  onData(listener: (chunk: Uint8Array) => void) { this.data = listener; }
  onExit(listener: (code: number | null, stderr: string) => void) { this.exit = listener; }
  kill() { this.killed++; this.exit(null, ""); }
  initialized(error?: string, capabilities: Record<string, unknown> = {}) {
    const id = this.sent.find((message) => message.method === "initialize")!.id;
    const body = JSON.stringify({
      jsonrpc: "2.0", id,
      ...(error ? { error: { code: -32603, message: error } } : { result: { capabilities: { textDocumentSync: 1, ...capabilities } } }),
    });
    this.data(encoder.encode(`Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`));
  }
  diagnostics(uri: string, diagnostics: unknown[], version?: number) {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri, diagnostics, version },
    });
    this.data(encoder.encode(`Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`));
  }
  messages(method: string) { return this.sent.filter((message) => message.method === method); }
  reply(to: number | string, result: unknown) {
    const id = typeof to === "number" ? to : this.messages(to).at(-1)!.id;
    this.feedMessage({ jsonrpc: "2.0", id, result });
  }
  ask(id: number, method: string, params: unknown) { this.feedMessage({ jsonrpc: "2.0", id, method, params }); }
  private feedMessage(message: unknown) {
    const body = JSON.stringify(message);
    this.data(encoder.encode(`Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`));
  }
}

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function clock() {
  type Timer = ReturnType<typeof setTimeout>;
  let next = 0;
  const timers = new Map<Timer, { delay: number; run: () => void }>();
  const schedule = spyOn(globalThis, "setTimeout").mockImplementation(((handler: (...args: any[]) => void, delay = 0, ...args: any[]) => {
    const timer = ++next as unknown as Timer;
    timers.set(timer, { delay, run: () => handler(...args) });
    return timer;
  }) as typeof setTimeout);
  const cancel = spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    timers.delete(timer as Timer);
  });
  return {
    count: (delay: number) => [...timers.values()].filter((timer) => timer.delay === delay).length,
    run(delay: number) {
      for (const [id, timer] of [...timers]) {
        if (timer.delay !== delay) continue;
        timers.delete(id);
        timer.run();
      }
    },
    restore() { schedule.mockRestore(); cancel.mockRestore(); },
  };
}

const realHome = process.env.HOME;
beforeAll(() => { process.env.HOME = "/synthetic/home"; });
afterAll(() => { process.env.HOME = realHome; });

async function setup(
  options: Partial<Pick<HostContext, "locale" | "which" | "exec" | "readFile" | "root">> = {},
  savedServers: string | undefined = JSON.stringify([{ id: "typescript", enabled: true }]),
) {
  const time = clock();
  const children: FakeChild[] = [];
  const preferences = new Map(savedServers === undefined ? [] : [["servers", savedServers]]);
  const spawned: string[][] = [];
  const events: { name: string; payload: unknown }[] = [];
  let held = 0;
  let releases = 0;
  const context = {
    locale: () => "en",
    preference: (key: string) => preferences.get(key),
    setPreference: (key: string, value: string) => preferences.set(key, value),
    which: () => "/synthetic/typescript-language-server",
    root: () => "/synthetic",
    workspace: () => ({ id: "fixture", name: "synthetic" }),
    spawn: (command: string[]) => { spawned.push(command); const child = new FakeChild(); children.push(child); return child; },
    emit: (name: string, payload: unknown) => events.push({ name, payload }),
    toast: () => {},
    hold: () => { held++; return () => { held--; releases++; }; },
    ...options,
  } as unknown as HostContext<Notices>;
  const service = await make(context);
  return {
    service, handlers: service.handlers, children, time, events, preferences, spawned,
    held: () => held,
    releases: () => releases,
    async done() { try { await service.dispose?.(); } finally { time.restore(); } },
  };
}

const sampleDiagnostic: Diagnostic = {
  severity: 2,
  message: "Example",
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
};

test("diagnose reads the editor's open document from the board", async () => {
  const fixture = await setup();
  try {
    const opening = fixture.handlers.open({ path, text: "unsaved" });
    const child = fixture.children[0]!;
    child.initialized();
    await opening;
    child.diagnostics(`file://${path}`, [sampleDiagnostic]);
    const expected = {
      diagnostics: { [path]: [sampleDiagnostic] },
      checkedPaths: [path],
      unsupportedPaths: [],
    };
    expect(await fixture.handlers.diagnose({})).toEqual(expected);
    expect(await fixture.handlers.diagnose({ paths: [path] })).toEqual(expected);
    expect(child.messages("textDocument/didClose")).toEqual([]);
    fixture.handlers.change({ path, text: "still open" });
    expect(child.messages("textDocument/didOpen")).toHaveLength(1);
    expect(child.messages("textDocument/didChange")).toHaveLength(1);
  } finally { await fixture.done(); }
});

test("diagnose opens a disk file, waits for publication, and closes it", async () => {
  const fixture = await setup({ readFile: async () => "on disk" });
  try {
    const diskPath = "/synthetic/file #1.ts";
    const uri = "file:///synthetic/file%20%231.ts";
    const pending = fixture.handlers.diagnose({ paths: [diskPath] });
    await flush();
    const child = fixture.children[0]!;
    child.initialized();
    await flush();
    expect(child.messages("textDocument/didOpen")[0]?.params.textDocument).toMatchObject({ uri, text: "on disk" });
    expect(fixture.time.count(4000)).toBe(1);
    expect(child.messages("textDocument/didClose")).toEqual([]);
    child.diagnostics(uri, [sampleDiagnostic]);
    expect(fixture.time.count(4000)).toBe(1);
    fixture.time.run(600);
    expect(await pending).toEqual({
      diagnostics: { [diskPath]: [sampleDiagnostic] },
      checkedPaths: [diskPath],
      unsupportedPaths: [],
    });
    expect(child.messages("textDocument/didClose")[0]?.params.textDocument).toEqual({ uri });
    expect(fixture.handlers.problems(undefined)).toEqual({});
    expect(fixture.time.count(4000)).toBe(0);
    expect(fixture.held()).toBe(0);
  } finally { await fixture.done(); }
});

test("diagnose waits for a later publication that follows a partial one", async () => {
  const fixture = await setup({ readFile: async () => "on disk" });
  try {
    const pending = fixture.handlers.diagnose({ paths: [path] });
    await flush();
    const child = fixture.children[0]!;
    child.initialized();
    await flush();
    child.diagnostics(`file://${path}`, []);
    child.diagnostics(`file://${path}`, [sampleDiagnostic]);
    fixture.time.run(600);
    expect(await pending).toMatchObject({ diagnostics: { [path]: [sampleDiagnostic] } });
  } finally { await fixture.done(); }
});

test("diagnose reports an unreadable file as not checked", async () => {
  const fixture = await setup({ readFile: async () => undefined });
  try {
    expect(await fixture.handlers.diagnose({ paths: [path] })).toEqual({
      diagnostics: {},
      checkedPaths: [],
      unsupportedPaths: [path],
    });
  } finally { await fixture.done(); }
});

test("diagnose lists paths with no enabled language server", async () => {
  const fixture = await setup();
  try {
    const requested = ["/synthetic/a.txt", "/synthetic/a.py"];
    expect(await fixture.handlers.diagnose({ paths: requested })).toEqual({
      diagnostics: {},
      checkedPaths: [],
      unsupportedPaths: requested,
    });
    expect(fixture.children).toEqual([]);
  } finally { await fixture.done(); }
});

test("diagnose keeps a temporary file open for overlapping readers with different deadlines", async () => {
  const fixture = await setup({ readFile: async () => "on disk" });
  try {
    const quick = fixture.handlers.diagnose({ paths: [path], timeoutMs: 10 });
    const patient = fixture.handlers.diagnose({ paths: [path], timeoutMs: 20 });
    await flush();
    const child = fixture.children[0]!;
    child.initialized();
    await flush();
    fixture.time.run(10);
    expect(await quick).toMatchObject({ diagnostics: { [path]: [] } });
    expect(child.messages("textDocument/didClose")).toEqual([]);
    child.diagnostics(`file://${path}`, []);
    fixture.time.run(600);
    expect(await patient).toMatchObject({ diagnostics: { [path]: [] } });
    expect(fixture.time.count(20)).toBe(0);
    expect(child.messages("textDocument/didOpen")).toHaveLength(1);
    expect(child.messages("textDocument/didClose")).toHaveLength(1);
  } finally { await fixture.done(); }
});

test("diagnose leaves a temporary document open when the editor takes ownership", async () => {
  const fixture = await setup({ readFile: async () => "on disk" });
  try {
    const pending = fixture.handlers.diagnose({ paths: [path], timeoutMs: 20 });
    await flush();
    const child = fixture.children[0]!;
    child.initialized();
    await flush();
    expect(child.messages("textDocument/didOpen")).toHaveLength(1);
    await fixture.handlers.open({ path, text: "unsaved" });
    expect(child.messages("textDocument/didChange")[0]?.params.contentChanges).toEqual([{ text: "unsaved" }]);
    fixture.time.run(20);
    await pending;
    expect(child.messages("textDocument/didClose")).toEqual([]);
    fixture.handlers.close({ path });
    expect(child.messages("textDocument/didClose")).toHaveLength(1);
  } finally { await fixture.done(); }
});

test("LSP uses the current host locale for missing tools and unopened files", async () => {
  let locale: ReturnType<HostContext["locale"]> = "pt";
  const f = await setup({ locale: () => locale, which: () => undefined });
  try {
    expect(() => f.handlers.change({ path, text: "" })).toThrow("O arquivo não está aberto no servidor.");
    await expect(f.handlers.open({ path, text: "" })).rejects.toThrow(
      "TypeScript e JavaScript: typescript-language-server não está instalado.",
    );
    locale = "en";
    expect(() => f.handlers.change({ path, text: "" })).toThrow("The file is not open on the server.");
    await expect(f.handlers.open({ path, text: "" })).rejects.toThrow(
      "TypeScript and JavaScript: typescript-language-server is not installed.",
    );
  } finally { await f.done(); }
});

test("close during initialize cancels the open and leaves an idle server that can stop", async () => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "old" });
    const child = f.children[0]!;
    f.handlers.close({ path });
    child.initialized();
    expect(await opening).toBeUndefined();
    expect(child.messages("textDocument/didOpen")).toEqual([]);
    expect(child.messages("textDocument/didClose")).toEqual([]);
    expect(() => f.handlers.change({ path, text: "late" })).toThrow("not open");
    expect(f.held()).toBe(0);
    expect(f.time.count(idleMs)).toBe(1);
    f.time.run(idleMs);
    expect(child.killed).toBe(1);
    expect(f.handlers.servers(undefined)).toMatchObject([{ running: false }, {}, {}, {}]);
  } finally { await f.done(); }
});

test("open A / close / open B for the same URI only opens B and cancels the idle clock", async () => {
  const f = await setup();
  try {
    const first = f.handlers.open({ path, text: "old" });
    f.handlers.close({ path });
    const second = f.handlers.open({ path, text: "new" });
    const child = f.children[0]!;
    child.initialized();
    expect(await Promise.all([first, second])).toEqual([undefined, { server: "typescript" }]);
    expect(f.children).toHaveLength(1);
    expect(child.messages("textDocument/didOpen").map((message) => message.params.textDocument)).toEqual([
      { uri: "file:///synthetic/a.ts", version: 1, languageId: "typescript", text: "new" },
    ]);
    expect(child.messages("textDocument/didChange")).toEqual([]);
    expect(f.time.count(idleMs)).toBe(0);
    expect(f.held()).toBe(1);
    f.handlers.change({ path, text: "newer" });
    expect(child.messages("textDocument/didChange")[0]!.params.textDocument.version).toBe(2);
    f.handlers.close({ path });
    f.handlers.close({ path });
    expect(child.messages("textDocument/didClose")).toHaveLength(1);
    expect(f.held()).toBe(0);
    expect(f.releases()).toBe(1);
    expect(f.time.count(idleMs)).toBe(1);
  } finally { await f.done(); }
});

test("closing one pending document preserves another document starting on the same server", async () => {
  const f = await setup();
  const other = "/synthetic/b.ts";
  try {
    const first = f.handlers.open({ path, text: "old" });
    const second = f.handlers.open({ path: other, text: "kept" });
    f.handlers.close({ path });
    const child = f.children[0]!;
    child.initialized();
    expect(await Promise.all([first, second])).toEqual([undefined, { server: "typescript" }]);
    expect(child.messages("textDocument/didOpen").map((message) => message.params.textDocument.uri)).toEqual(["file:///synthetic/b.ts"]);
    expect(f.time.count(idleMs)).toBe(0);
    expect(f.held()).toBe(1);
    f.handlers.close({ path: other });
    expect(f.held()).toBe(0);
    f.time.run(idleMs);
    expect(child.killed).toBe(1);
  } finally { await f.done(); }
});

test("concurrent opens of one URI synchronize only the latest text", async () => {
  const f = await setup();
  try {
    const first = f.handlers.open({ path, text: "old" });
    const second = f.handlers.open({ path, text: "new" });
    const child = f.children[0]!;
    child.initialized();
    expect(await Promise.all([first, second])).toEqual([undefined, { server: "typescript" }]);
    expect(child.messages("textDocument/didOpen")[0]!.params.textDocument.text).toBe("new");
    expect(child.messages("textDocument/didChange")).toEqual([]);
    expect(f.held()).toBe(1);
  } finally { await f.done(); }
});

test("reports diagnostics for unopened files and clears them when their server stops", async () => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "old" });
    const child = f.children[0]!;
    child.initialized();
    await opening;
    const unopened = "/synthetic/b.ts";
    const problem: Diagnostic = {
      severity: 1,
      message: "Example",
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    };
    child.diagnostics(`file://${unopened}`, [problem]);
    expect(f.handlers.problems(undefined)).toEqual({ [unopened]: [problem] });
    expect(f.events.at(-1)).toEqual({
      name: "diagnostics", payload: { workspaceId: "fixture", path: unopened, diagnostics: [problem] },
    });
    f.handlers.change({ path, text: "new" });
    child.diagnostics(`file://${path}`, [problem], 1);
    expect(f.handlers.problems(undefined)).toEqual({ [unopened]: [problem] });
    f.handlers.configure({ id: "typescript", enabled: false });
    expect(f.handlers.problems(undefined)).toEqual({});
    expect(f.events).toContainEqual({
      name: "diagnostics", payload: { workspaceId: "fixture", path: unopened, diagnostics: [] },
    });
  } finally { await f.done(); }
});

test("close also cancels an open awaiting an already initialized server", async () => {
  const f = await setup();
  try {
    const initial = f.handlers.open({ path, text: "initial" });
    const child = f.children[0]!;
    child.initialized();
    await initial;
    f.handlers.close({ path });
    const reopening = f.handlers.open({ path, text: "cancelled" });
    f.handlers.close({ path });
    expect(await reopening).toBeUndefined();
    expect(child.messages("textDocument/didOpen")).toHaveLength(1);
    expect(() => f.handlers.change({ path, text: "late" })).toThrow("not open");
    expect(f.held()).toBe(0);
    expect(f.time.count(idleMs)).toBe(1);
  } finally { await f.done(); }
});

test("dispose rejects an unresolved initialize and kills the child exactly once", async () => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "cancelled" });
    const child = f.children[0]!;
    await f.service.dispose?.();
    await expect(opening).rejects.toThrow("stopped");
    child.initialized();
    expect(child.messages("textDocument/didOpen")).toEqual([]);
    expect(f.held()).toBe(0);
    expect(f.time.count(idleMs)).toBe(0);
    await f.service.dispose?.();
    expect(child.killed).toBe(1);
  } finally { await f.done(); }
});

test("dispose after the initialize reply prevents queued continuations from reviving the service", async () => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "cancelled" });
    const child = f.children[0]!;
    child.initialized();
    await f.service.dispose?.();
    expect(await opening).toBeUndefined();
    expect(child.messages("initialized")).toEqual([]);
    expect(child.messages("textDocument/didOpen")).toEqual([]);
    expect(f.events.filter((event) => event.name === "server")).toEqual([
      { name: "server", payload: { id: "typescript", running: false, error: undefined } },
    ]);
    expect(f.held()).toBe(0);
    expect(f.time.count(idleMs)).toBe(0);
    expect(await f.handlers.open({ path, text: "after disposal" })).toBeUndefined();
    expect(f.children).toHaveLength(1);
  } finally { await f.done(); }
});

test("reconfiguration invalidates the old server without disturbing a replacement for the same URI", async () => {
  const f = await setup();
  try {
    const first = f.handlers.open({ path, text: "old" });
    const old = f.children[0]!;
    old.initialized();
    f.handlers.configure({ id: "typescript", command: ["replacement", "--stdio"] });
    const second = f.handlers.open({ path, text: "new" });
    const replacement = f.children[1]!;
    replacement.initialized();
    expect(await Promise.all([first, second])).toEqual([undefined, { server: "typescript" }]);
    expect(old.messages("initialized")).toEqual([]);
    expect(old.messages("textDocument/didOpen")).toEqual([]);
    expect(old.killed).toBe(1);
    expect(replacement.messages("textDocument/didOpen")[0]!.params.textDocument.text).toBe("new");
    expect(f.handlers.servers(undefined)).toMatchObject([{ running: true, command: ["replacement", "--stdio"] }, {}, {}, {}]);
    expect(f.held()).toBe(1);
    expect(replacement.killed).toBe(0);
  } finally { await f.done(); }
});

test.each(["error", "timeout"])("initialize %s releases the failed child and permits retry", async (failure) => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "failed" });
    const failed = f.children[0]!;
    if (failure === "error") failed.initialized("initialize refused");
    else f.time.run(15_000);
    await expect(opening).rejects.toThrow(failure === "error" ? "initialize refused" : "no answer");
    expect(failed.killed).toBe(1);
    expect(f.held()).toBe(0);
    expect(f.time.count(idleMs)).toBe(0);
    const retry = f.handlers.open({ path, text: "retry" });
    const replacement = f.children[1]!;
    replacement.initialized();
    expect(await retry).toEqual({ server: "typescript" });
    expect(replacement.messages("textDocument/didOpen")[0]!.params.textDocument.text).toBe("retry");
  } finally { await f.done(); }
});

test("workspace symbols come from the running servers, and nothing without one", async () => {
  const f = await setup();
  try {
    expect(await f.handlers.symbols({ query: "a" })).toBeUndefined();
    const opening = f.handlers.open({ path, text: "old" });
    const child = f.children[0]!;
    child.initialized();
    await opening;
    const asked = f.handlers.symbols({ query: "Tot" });
    await Promise.resolve();
    await Promise.resolve();
    const request = child.messages("workspace/symbol")[0]!;
    expect(request.params).toEqual({ query: "Tot" });
    child.reply(request.id!, [
      { name: "Total", kind: 5, containerName: "billing", location: { uri: "file:///synthetic/b%20c.ts", range: { start: { line: 4, character: 2 }, end: { line: 4, character: 7 } } } },
      { name: "Bare", location: { uri: "file:///synthetic/d.ts" } },
      { name: "Remote", kind: 5, location: { uri: "untitled:x" } },
    ]);
    expect(await asked).toEqual([
      { name: "Total", kind: 5, container: "billing", path: "/synthetic/b c.ts", line: 4 },
      { name: "Bare", kind: 0, container: undefined, path: "/synthetic/d.ts", line: 0 },
    ]);
  } finally { await f.done(); }
});

test("code actions carry the overlapping diagnostics and come back as actions", async () => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "let x = 1" });
    const child = f.children[0]!;
    child.initialized();
    await opening;
    const at = (line: number, from: number, to: number) => ({ start: { line, character: from }, end: { line, character: to } });
    const near: Diagnostic = { severity: 1, message: "unused", range: at(0, 4, 5) };
    const far: Diagnostic = { severity: 2, message: "elsewhere", range: at(3, 0, 1) };
    child.diagnostics(`file://${path}`, [near, far], 1);
    const asking = f.handlers.codeAction({ path, range: at(0, 0, 9) });
    expect(child.messages("textDocument/codeAction")[0]!.params).toEqual({
      textDocument: { uri: "file:///synthetic/a.ts" },
      range: at(0, 0, 9),
      context: { diagnostics: [near], triggerKind: 1 },
    });
    child.reply("textDocument/codeAction", [
      { title: "Remove x", kind: "quickfix", edit: { changes: {} } },
      { title: "Organize", command: "organize", arguments: [1] },
      { title: "Off", disabled: { reason: "no" } },
    ]);
    expect(await asking).toEqual([
      { title: "Remove x", kind: "quickfix", edit: { changes: {} } },
      { title: "Organize", command: { title: "Organize", command: "organize", arguments: [1] } },
    ]);
  } finally { await f.done(); }
});

test("applying an action resolves it, runs its command and gathers the server's edits", async () => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "x" });
    const child = f.children[0]!;
    child.initialized();
    await opening;
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    const applying = f.handlers.codeActionApply({ path, action: { title: "Fix", data: { id: 7 } } });
    expect(child.messages("codeAction/resolve")[0]!.params).toEqual({ title: "Fix", data: { id: 7 } });
    child.reply("codeAction/resolve", {
      title: "Fix",
      edit: { documentChanges: [{ textDocument: { uri: `file://${path}`, version: 1 }, edits: [{ range, newText: "y" }] }] },
      command: { title: "Fix", command: "after", arguments: ["a"] },
    });
    await flush();
    expect(child.messages("workspace/executeCommand")[0]!.params).toEqual({ command: "after", arguments: ["a"] });
    child.ask(99, "workspace/applyEdit", { edit: { changes: { "file:///synthetic/b.ts": [{ range, newText: "z" }] } } });
    await flush();
    expect(child.sent.find((message: any) => message.id === 99 && !message.method)).toMatchObject({ result: { applied: true } });
    child.reply("workspace/executeCommand", null);
    expect(await applying).toEqual({ [path]: [{ range, newText: "y" }], "/synthetic/b.ts": [{ range, newText: "z" }] });
    child.ask(100, "workspace/applyEdit", { edit: { changes: {} } });
    await flush();
    expect(child.sent.find((message: any) => message.id === 100 && !message.method)).toMatchObject({ result: { applied: false } });
  } finally { await f.done(); }
});

const enabledById = (servers: unknown) =>
  Object.fromEntries((servers as ServerState[]).map((server) => [server.id, server.enabled]));

test("with nothing saved TypeScript and Rust are on, Python and Go are off", async () => {
  const f = await setup({}, undefined);
  try {
    expect(enabledById(f.handlers.servers(undefined))).toEqual({ typescript: true, rust: true, python: false, go: false });
  } finally { await f.done(); }
});

test("the old preference format keeps the saved choice and is rewritten as differences", async () => {
  const oldFormat = JSON.stringify([{
    id: "typescript", name: "TypeScript", enabled: false,
    extensions: ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"],
    command: ["typescript-language-server", "--stdio"],
  }]);
  const f = await setup({}, oldFormat);
  try {
    expect(f.handlers.servers(undefined)).toMatchObject([{ id: "typescript", name: "TypeScript and JavaScript", enabled: false }, {}, {}, {}]);
    f.handlers.configure({ id: "python", enabled: true });
    expect(JSON.parse(f.preferences.get("servers")!)).toEqual([
      { id: "typescript", enabled: false }, { id: "rust" }, { id: "python", enabled: true }, { id: "go" },
    ]);
  } finally { await f.done(); }
});

function executableIn(folder: string, name: string) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), "");
  chmodSync(join(folder, name), 0o755);
  return join(folder, name);
}

test("a project binary wins over PATH, and user folders are searched with the alternative's arguments", async () => {
  const folder = mkdtempSync(join(tmpdir(), "lsp-resolve-"));
  const previousHome = process.env.HOME;
  process.env.HOME = join(folder, "home");
  const projectBinary = executableIn(join(folder, "node_modules/.bin"), "typescript-language-server");
  const pylsp = executableIn(join(folder, "home/.local/bin"), "pylsp");
  const f = await setup(
    { root: () => folder, which: (name) => (name === "typescript-language-server" ? "/synthetic/global" : undefined) },
    JSON.stringify([{ id: "python", enabled: true }]),
  );
  try {
    expect(f.handlers.servers(undefined)).toMatchObject([{ found: projectBinary }, {}, { found: pylsp }, {}]);
    const opening = f.handlers.open({ path: "/synthetic/a.pyi", text: "" });
    f.children[0]!.initialized();
    await opening;
    expect(f.spawned).toEqual([[pylsp]]);
    expect(f.children[0]!.messages("textDocument/didOpen")[0]!.params.textDocument.languageId).toBe("python");
  } finally {
    process.env.HOME = previousHome;
    await f.done();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("install runs the available installer, reports progress and a failure", async () => {
  const ran: string[][] = [];
  let finish = (_code: number) => {};
  const f = await setup({
    which: (name) => (name === "pipx" || name === "python3" ? `/synthetic/${name}` : undefined),
    exec: (command) => {
      ran.push(command);
      return new Promise((resolve) => { finish = (code) => resolve({ code, stdout: "", stderr: "a\nb\nc\nno network\n" }); });
    },
  });
  const python = (servers: unknown) => (servers as ServerState[]).find((server) => server.id === "python")!;
  try {
    expect(python(f.handlers.servers(undefined)).installCommand).toEqual(["pipx", "install", "basedpyright"]);
    expect((f.handlers.servers(undefined) as ServerState[]).find((server) => server.id === "go")!.installCommand).toBeUndefined();
    const installing = f.handlers.install({ id: "python" });
    expect(python(f.handlers.servers(undefined)).installing).toBe(true);
    finish(1);
    const after = python(await installing);
    expect(ran).toEqual([["/synthetic/pipx", "install", "basedpyright"]]);
    expect(after.installing).toBeUndefined();
    expect(after.error).toBe("Installing Python failed: b\nc\nno network");
    expect(f.events.at(-1)).toEqual({ name: "server", payload: { id: "python", running: false, error: after.error } });
    const retry = f.handlers.install({ id: "python" });
    finish(0);
    expect(python(await retry).error).toBeUndefined();
    expect(f.held()).toBe(0);
    await expect(f.handlers.install({ id: "go" })).rejects.toThrow("No installer is available for Go.");
  } finally { await f.done(); }
});

test.each([
  ["string", ["a: A", "aa: A"]],
  ["offset", [[3, 7], [9, 14]]],
])("signature help turns %s parameter labels into offsets", async (_kind, labels) => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "fn(" });
    const child = f.children[0]!;
    child.initialized();
    await opening;
    const asking = f.handlers.signatureHelp({ path, line: 0, character: 3, triggerCharacter: "(" });
    expect(child.messages("textDocument/signatureHelp")[0]!.params.context).toEqual({ triggerKind: 2, triggerCharacter: "(", isRetrigger: false });
    child.reply("textDocument/signatureHelp", {
      signatures: [{ label: "fn(a: A, aa: A)", documentation: { kind: "markdown", value: "doc" }, parameters: [{ label: labels[0], documentation: "first" }, { label: labels[1] }] }],
      activeParameter: 1,
    });
    expect(await asking).toEqual({
      signatures: [{ label: "fn(a: A, aa: A)", documentation: "doc", parameters: [{ start: 3, end: 7, documentation: "first" }, { start: 9, end: 14 }] }],
      activeSignature: 0,
      activeParameter: 1,
    });
    const empty = f.handlers.signatureHelp({ path, line: 0, character: 3 });
    child.reply("textDocument/signatureHelp", { signatures: [] });
    expect(await empty).toBeUndefined();
  } finally { await f.done(); }
});

test("prepare skips servers without call hierarchy", async () => {
  const fixture = await setup();
  try {
    const position = { path, line: 0, character: 0 };
    expect(await fixture.handlers.prepareCallHierarchy(position)).toEqual({ supported: false });
    const opening = fixture.handlers.open({ path, text: "fn()" });
    const child = fixture.children[0]!;
    child.initialized();
    await opening;
    expect(await fixture.handlers.prepareCallHierarchy(position)).toEqual({ supported: false });
    expect(child.messages("textDocument/prepareCallHierarchy")).toEqual([]);
  } finally { await fixture.done(); }
});

test("call hierarchy preserves server items and locates calls in the calling file", async () => {
  const fixture = await setup();
  try {
    const opening = fixture.handlers.open({ path, text: "fn()" });
    const child = fixture.children[0]!;
    child.initialized(undefined, { callHierarchyProvider: {} });
    await opening;
    const range = { start: { line: 3, character: 1 }, end: { line: 3, character: 5 } };
    const source = { name: "source", kind: 12, uri: `file://${path}`, range, selectionRange: range, data: { symbol: "opaque" } };
    const other = { ...source, name: "other", uri: "file:///synthetic/other%20file.ts", data: null };
    const otherPath = "/synthetic/other file.ts";
    const position = { path, line: 3, character: 1 };
    const preparing = fixture.handlers.prepareCallHierarchy(position);
    expect(child.messages("initialize")[0]!.params.capabilities.textDocument).toHaveProperty("callHierarchy");
    expect(child.messages("textDocument/prepareCallHierarchy")[0]!.params).toEqual({
      textDocument: { uri: source.uri },
      position: range.start,
    });
    child.reply("textDocument/prepareCallHierarchy", [source, { ...other, uri: "untitled:other" }]);
    const prepared = await preparing;
    expect(prepared).toEqual({ supported: true, items: [{ ...source, path }] });
    if (!prepared.supported) throw new Error("Expected call hierarchy");
    const incoming = fixture.handlers["callHierarchy/incomingCalls"]({ path, item: prepared.items[0]! });
    expect(child.messages("callHierarchy/incomingCalls")[0]!.params).toEqual({ item: source });
    child.reply("callHierarchy/incomingCalls", [{ from: other, fromRanges: [range] }]);
    const callers = await incoming;
    expect(callers).toEqual([{ item: { ...other, path: otherPath }, sites: [{ path: otherPath, range }] }]);
    const outgoing = fixture.handlers["callHierarchy/outgoingCalls"]({ path, item: callers[0]!.item });
    expect(child.messages("callHierarchy/outgoingCalls")[0]!.params).toEqual({ item: other });
    child.reply("callHierarchy/outgoingCalls", [{ to: source, fromRanges: [range] }]);
    expect(await outgoing).toEqual([{ item: { ...source, path }, sites: [{ path: otherPath, range }] }]);
  } finally { await fixture.done(); }
});

test("call hierarchy treats null as an empty result on a supporting server", async () => {
  const fixture = await setup();
  try {
    const opening = fixture.handlers.open({ path, text: "no symbol" });
    const child = fixture.children[0]!;
    child.initialized(undefined, { callHierarchyProvider: true });
    await opening;
    const preparing = fixture.handlers.prepareCallHierarchy({ path, line: 0, character: 0 });
    child.reply("textDocument/prepareCallHierarchy", null);
    expect(await preparing).toEqual({ supported: true, items: [] });
  } finally { await fixture.done(); }
});

test("incremental sync replaces whole surrogate pairs and keeps CRLF intact", async () => {
  const fixture = await setup();
  try {
    const opening = fixture.handlers.open({ path, text: "a\r\nx😀;\n" });
    const child = fixture.children[0]!;
    child.initialized(undefined, { textDocumentSync: { change: 2 } });
    await opening;
    fixture.handlers.change({ path, text: "a\r\nx😁;\n" });
    fixture.handlers.change({ path, text: "a\nx😁;\n" });
    const changes = child.messages("textDocument/didChange").map(message => message.params.contentChanges[0]);
    expect(changes).toEqual([
      { range: { start: { line: 1, character: 1 }, end: { line: 1, character: 3 } }, text: "😁" },
      { range: { start: { line: 0, character: 1 }, end: { line: 1, character: 0 } }, text: "\n" },
    ]);
  } finally { await fixture.done(); }
});

test("superseding a hover cancels just that query and ignores late replies", async () => {
  const fixture = await setup();
  try {
    const opening = fixture.handlers.open({ path, text: "abc" });
    const child = fixture.children[0]!;
    child.initialized();
    await opening;
    const position = { path, line: 0, character: 1 };
    const first = fixture.handlers.hover(position);
    const pending = child.messages("textDocument/hover")[0]!.id!;
    const completion = fixture.handlers.completion(position);
    const next = fixture.handlers.hover({ ...position, character: 2 });
    expect(child.messages("$/cancelRequest").map(message => message.params.id)).toEqual([pending]);
    child.reply(pending, { contents: "stale" });
    child.reply("textDocument/hover", { contents: "new" });
    expect(await first).toBeUndefined();
    expect((await next)?.contents).toBe("new");
    fixture.handlers.change({ path, text: "abc!" });
    expect(await completion).toEqual([]);
    expect(child.messages("$/cancelRequest")).toHaveLength(2);
    expect(child.messages("textDocument/didChange")[0]!.params.contentChanges).toEqual([{ text: "abc!" }]);
    expect(await fixture.handlers.documentSymbols({ path })).toBeUndefined();
  } finally { await fixture.done(); }
});

test("resolves imports, hierarchical symbols and save-only actions", async () => {
  const fixture = await setup();
  try {
    const opening = fixture.handlers.open({ path, text: "Fo" });
    const child = fixture.children[0]!;
    child.initialized(undefined, { documentSymbolProvider: true, completionProvider: { resolveProvider: true } });
    await opening;
    const completion = fixture.handlers.completion({ path, line: 0, character: 2 });
    const suggestion = { label: "Foo", sortText: "001", filterText: "Foo", data: 42 };
    child.reply("textDocument/completion", [suggestion]);
    await flush();
    const range = sampleDiagnostic.range;
    const additionalTextEdits = [{ range, newText: "import { Foo }" }];
    child.reply("completionItem/resolve", { additionalTextEdits, documentation: "Foo type" });
    expect(await completion).toMatchObject([{ label: "Foo", sortText: "001", additionalTextEdits, documentation: "Foo type" }]);
    const symbols = fixture.handlers.documentSymbols({ path });
    const hierarchy = [{ name: "Foo", kind: 5, range, children: [] }];
    child.reply("textDocument/documentSymbol", hierarchy);
    expect(await symbols).toEqual(hierarchy);
    const actions = fixture.handlers.codeAction({ path, range, only: "source.fixAll" });
    expect(child.messages("textDocument/codeAction")[0]!.params.context.only).toEqual(["source.fixAll"]);
    child.reply("textDocument/codeAction", []);
    expect(await actions).toEqual([]);
  } finally { await fixture.done(); }
});

test("workspace edits with stale versions or file operations never apply partially", async () => {
  const fixture = await setup();
  try {
    const opening = fixture.handlers.open({ path, text: "x" });
    fixture.children[0]!.initialized();
    await opening;
    fixture.handlers.change({ path, text: "xy" });
    const uri = `file://${path}`;
    const edits = [{ range: sampleDiagnostic.range, newText: "z" }];
    for (const change of [{ textDocument: { uri, version: 1 }, edits }, { kind: "delete", uri }]) {
      const edit = { changes: { [uri]: edits }, documentChanges: [change] };
      await expect(fixture.handlers.codeActionApply({ path, action: { title: "Fix", edit } })).rejects.toThrow();
    }
  } finally { await fixture.done(); }
});

const crash = (child: FakeChild) => (child as unknown as { exit: (code: number, stderr: string) => void }).exit(137, "");

test("a crashed server restarts and reopens the documents with their latest text", async () => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "old" });
    f.children[0]!.initialized();
    await opening;
    f.handlers.change({ path, text: "edited" });
    crash(f.children[0]!);
    f.handlers.change({ path, text: "edited while restarting" });
    const restarted = f.children[1]!;
    restarted.initialized();
    await flush();
    expect(restarted.messages("textDocument/didOpen").map((message) => message.params.textDocument.text))
      .toEqual(["edited while restarting"]);
  } finally { await f.done(); }
});

test("an open interrupted by a crash during startup is answered by the replacement server", async () => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "old" });
    crash(f.children[0]!);
    await flush();
    f.children[1]!.initialized();
    expect(await opening).toMatchObject({ server: expect.any(String) });
    expect(f.children[1]!.messages("textDocument/didOpen")).toHaveLength(1);
  } finally { await f.done(); }
});

test("a server that keeps crashing stops being restarted", async () => {
  const f = await setup();
  try {
    const opening = f.handlers.open({ path, text: "old" });
    f.children[0]!.initialized();
    await opening;
    for (let index = 0; index < 4; index++) {
      crash(f.children[index]!);
      f.children[index + 1]?.initialized();
      await flush();
    }
    expect(f.children).toHaveLength(4);
    expect(() => f.handlers.change({ path, text: "late" })).toThrow("not open");
  } finally { await f.done(); }
});
