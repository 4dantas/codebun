import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fnv1a64, sliceLines, stateFileName } from "../src/adapters/engines/acp-fs";
import { CursorAdapter } from "../src/adapters/engines/cursor";
import type { EngineEvent, NativeSession, PermissionAnswer, SessionOptions } from "../src/domain/types";
import { createCoordinator } from "../src/composition/local-coordinator";
import { Store } from "../src/adapters/storage/store";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { fakeAdapters, fixture as repository, until } from "./helpers";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
let directory = "";
let project = "";
let drafts = "";
let session: NativeSession | undefined;
const events: EngineEvent[] = [];
const asked: string[] = [];
let allow = false;
const previousDir = process.env.CODEBUN_UI_STATE_DIR;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "codebun-acp-fs-"));
  project = join(directory, "project");
  drafts = join(directory, "ui");
  await mkdir(project);
  process.env.CODEBUN_UI_STATE_DIR = drafts;
  events.length = 0;
  asked.length = 0;
  allow = false;
});
afterEach(async () => {
  await session?.close();
  session = undefined;
  if (previousDir === undefined) delete process.env.CODEBUN_UI_STATE_DIR;
  else process.env.CODEBUN_UI_STATE_DIR = previousDir;
  await rm(directory, { recursive: true, force: true });
});

async function open(extra: Partial<SessionOptions> = {}) {
  const executable = join(directory, "cursor-stand-in");
  const log = join(directory, "calls.jsonl");
  await writeFile(
    executable,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve(import.meta.dir, "fixtures/cursor-acp.ts"))} ${quote(log)} fs "$@"\n`,
  );
  await chmod(executable, 0o755);
  session = await new CursorAdapter(executable).open(
    { actorId: "fs-test", cwd: project, originCwd: project, roots: [project], mode: "code", instructions: "Fixture", ...extra },
    {
      emit: (event) => events.push(event),
      ask: async (request): Promise<PermissionAnswer> => {
        asked.push(request.title);
        return { allow };
      },
    },
  );
  return {
    calls: async (...calls: { method: string; params: object }[]) =>
      JSON.parse((await session!.turn(`FS:${JSON.stringify(calls)}`)).text) as { result?: any; error?: { code: number; message: string } }[],
    initialize: async () =>
      (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).find((row) => row.message?.method === "initialize").message,
  };
}

const read = (params: object) => ({ method: "fs/read_text_file", params });
const write = (params: object) => ({ method: "fs/write_text_file", params });
const draft = async (path: string, text: string, mtimeMs: number, baseText = "old") => {
  await mkdir(drafts, { recursive: true });
  await writeFile(
    join(drafts, stateFileName(`codebun.files.draft.v1:${path}`)),
    JSON.stringify({ schema: 1, path, text, base: { text: baseText, mtimeMs }, updatedAt: Date.now() }),
  );
};

test("draft file names follow the native storage: escaped bytes, FNV-1a past 238 bytes", () => {
  expect(stateFileName("codebun.files.draft.v1:/a b/ç.ts")).toBe("codebun.files.draft.v1%3A%2Fa%20b%2F%C3%A7.ts.json");
  expect(fnv1a64(new TextEncoder().encode("a"))).toBe("af63dc4c8601ec8c");
  const deep = stateFileName(`codebun.files.draft.v1:/home/${"pasta/".repeat(40)}ação.ts`);
  expect(deep.length).toBe(220 + 1 + 16 + ".json".length);
  expect(deep).not.toBe(stateFileName(`codebun.files.draft.v1:/home/${"pasta/".repeat(40)}acao.ts`));
});

test("lines are 1-based, keep their endings and stop at the limit", () => {
  const text = "one\r\ntwo\nthree\nfour";
  expect(sliceLines(text)).toBe(text);
  expect(sliceLines(text, 2, 2)).toBe("two\nthree\n");
  expect(sliceLines(text, 4)).toBe("four");
  expect(sliceLines(text, undefined, 1)).toBe("one\r\n");
  expect(sliceLines(text, 9, 3)).toBe("");
});

test("the client announces fs and reads the disk, by line and limit, with clear errors", async () => {
  const file = join(project, "notes.txt");
  await writeFile(file, "a\nb\nc\nd\n");
  await writeFile(join(project, "data.bin"), Buffer.from([1, 0, 2]));
  await writeFile(join(directory, "secret.txt"), "outside");
  const agent = await open();
  expect((await agent.initialize()).params.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true });
  const answers = await agent.calls(
    read({ path: file }),
    read({ path: file, line: 2, limit: 2 }),
    read({ path: "notes.txt" }),
    read({ path: join(project, "missing.txt") }),
    read({ path: join(project, "data.bin") }),
    read({ path: join(directory, "secret.txt") }),
    read({ path: join(project, "..", "secret.txt") }),
    read({ path: file, line: 0 }),
  );
  expect(answers[0]).toEqual({ result: { content: "a\nb\nc\nd\n" } });
  expect(answers[1]).toEqual({ result: { content: "b\nc\n" } });
  expect(answers[2]!.error?.code).toBe(-32602);
  expect(answers[3]!.error).toMatchObject({ code: -32002, message: expect.stringContaining("missing.txt") });
  expect(answers[4]!.error?.message).toContain("data.bin");
  expect(answers[5]!.error?.message).toContain("secret.txt");
  expect(answers[6]!.error?.message).toContain("secret.txt");
  expect(answers[7]!.error?.code).toBe(-32602);
});

test("an open tab's unsaved text wins over the disk while its draft is over the disk version", async () => {
  const file = join(project, "main.ts");
  await writeFile(file, "one\ntwo\n");
  const { mtimeMs } = await stat(file);
  await draft(file, "one\nUNSAVED\nthree\n", mtimeMs);
  const agent = await open();
  const [buffer, lines] = await agent.calls(read({ path: file }), read({ path: file, line: 2, limit: 1 }));
  expect(buffer).toEqual({ result: { content: "one\nUNSAVED\nthree\n" } });
  expect(lines).toEqual({ result: { content: "UNSAVED\n" } });
  await draft(file, "stale", mtimeMs - 1000);
  const [disk] = await agent.calls(read({ path: file }));
  expect(disk).toEqual({ result: { content: "one\ntwo\n" } });
});

test("ACP reads a legacy BOM draft and writes edits in the original encoding", async () => {
  const file = join(project, "latin.txt");
  await writeFile(file, Buffer.from([0xef, 0xbb, 0xbf, 0xe7]));
  const { mtimeMs } = await stat(file);
  await draft(file, "Q\uFEFFç", mtimeMs, "\uFEFFç");
  const agent = await open();
  const [buffer, saved] = await agent.calls(read({ path: file }), write({ path: file, content: "Xç" }));
  expect(buffer).toEqual({ result: { content: "Qç" } });
  expect(saved).toEqual({ result: {} });
  expect(await readFile(file)).toEqual(Buffer.from([0xef, 0xbb, 0xbf, 0x58, 0xe7]));
});

test("a write goes to disk with its before and after, keeps CRLF and creates new files", async () => {
  const file = join(project, "crlf.txt");
  await writeFile(file, "a\r\nb\r\n");
  const created = join(project, "new", "deep", "file.ts");
  const agent = await open();
  const answers = await agent.calls(
    write({ path: file, content: "a\nB\n" }),
    write({ path: created, content: "export {};\n" }),
  );
  expect(answers).toEqual([{ result: {} }, { result: {} }]);
  expect(await readFile(file, "utf8")).toBe("a\r\nB\r\n");
  expect(await readFile(created, "utf8")).toBe("export {};\n");
  expect(events.filter((event) => event.type === "fileWrite")).toEqual([
    { type: "fileWrite", sessionId: "cursor-session", path: file, before: "a\r\nb\r\n", after: "a\r\nB\r\n" },
    { type: "fileWrite", sessionId: "cursor-session", path: created, before: null, after: "export {};\n" },
  ]);
});

test("writes outside the roots, in a read-only or Plan session, or declined settings are refused", async () => {
  const outside = join(directory, "outside.txt");
  const hook = join(project, ".git", "hooks", "pre-commit");
  let agent = await open();
  let answers = await agent.calls(
    write({ path: outside, content: "x" }),
    write({ path: join(project, "..", "outside.txt"), content: "x" }),
    write({ path: "relative.txt", content: "x" }),
    write({ path: hook, content: "#!/bin/sh\n" }),
  );
  expect(answers[0]!.error?.message).toContain(outside);
  expect(answers[1]!.error?.message).toContain(outside);
  expect(answers[2]!.error?.code).toBe(-32602);
  expect(answers[3]!.error?.message).toContain("pre-commit");
  expect(asked).toHaveLength(1);
  expect(await stat(outside).catch(() => null)).toBeNull();
  expect(await stat(hook).catch(() => null)).toBeNull();
  allow = true;
  [answers[0]] = await agent.calls(write({ path: hook, content: "#!/bin/sh\n" }));
  expect(answers[0]).toEqual({ result: {} });
  await session!.close();

  agent = await open({ readOnly: true });
  answers = await agent.calls(write({ path: join(project, "a.txt"), content: "x" }));
  expect(answers[0]!.error?.code).toBe(-32603);
  expect(await stat(join(project, "a.txt")).catch(() => null)).toBeNull();
  expect(events.some((event) => event.type === "fileWrite" && event.path.endsWith("a.txt"))).toBe(false);
});

test("a delegate's session reaches only its worktree", async () => {
  const worktree = join(directory, "worktree");
  await mkdir(worktree);
  await writeFile(join(project, "main.txt"), "main");
  const agent = await open({ cwd: worktree, roots: [worktree] });
  const [main, own] = await agent.calls(
    read({ path: join(project, "main.txt") }),
    write({ path: join(worktree, "main.txt"), content: "task" }),
  );
  expect(main!.error).toBeDefined();
  expect(own).toEqual({ result: {} });
});

test("the coordinator hands a write to the interface as agentFileWrite", async () => {
  const repo = await repository();
  try {
    const store = new Store(join(repo.directory, "state/db"));
    const adapters = fakeAdapters();
    const core = createCoordinator(store, await loadWorkspace(repo.repo), adapters);
    const pushed: any[] = [];
    core.on("agentFileWrite", (write) => pushed.push(write));
    adapters.codex.hold = true;
    const sending = core.send("Write");
    await until(() => !!adapters.codex.sessions[0]?.wait);
    const native = adapters.codex.sessions[0]!;
    native.sink.emit({ type: "fileWrite", sessionId: "native-1", path: join(repo.repo, "main.txt"), before: "a", after: "b" });
    native.wait!.resolve({ text: "done", status: "completed" });
    await sending;
    expect(pushed).toEqual([
      expect.objectContaining({
        conversationId: core.conversation.id,
        actorId: native.options.actorId,
        sessionId: "native-1",
        path: join(repo.repo, "main.txt"),
        before: "a",
        after: "b",
        turnStartedAt: expect.any(Number),
        at: expect.any(Number),
      }),
    ]);
    expect(core.messages().some((message) => message.text.includes("native-1"))).toBe(false);
    await core.shutdown();
  } finally {
    await repo.cleanup();
  }
});
