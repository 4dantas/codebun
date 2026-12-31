import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileHistory } from "./file-history";

const revisionBytes = 256 * 1024;
const historyBytes = 32 * 1024 * 1024;
const revisionsPerBatch = 16;
const batchCount = historyBytes / revisionBytes / revisionsPerBatch;

function fillHistoryToCapacity(history: FileHistory) {
  for (let batch = 0; batch < batchCount; batch++) {
    const revisions = Array.from({ length: revisionsPerBatch }, (_, offset) => {
      const savedAt = batch * revisionsPerBatch + offset + 1;
      return { text: String(savedAt).padEnd(revisionBytes, "x"), savedAt };
    });
    history.record("other", `/file-${batch}`, revisions);
  }
}

test("history is private, persistent, bounded and isolated by workspace and path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-file-history-"));
  try {
    const state = join(dir, "state.db");
    const history = new FileHistory(state);
    const versions = Array.from({ length: 25 }, (_, savedAt) => ({ text: String(savedAt), savedAt }));
    history.record("workspace", "/file", [...versions, versions[24]!]);
    const reopened = new FileHistory(state);
    const list = reopened.list("workspace", "/file");
    expect(list).toHaveLength(20);
    expect(list.map(({ savedAt }) => savedAt)).toEqual(versions.slice(-20).reverse().map(({ savedAt }) => savedAt));
    expect(list[0]).not.toHaveProperty("text");
    expect(reopened.read("workspace", "/file", list[0]!.id)).toBe("24");
    expect(reopened.read("workspace", "/other", list[0]!.id)).toBeNull();
    expect(reopened.read("other", "/file", list[0]!.id)).toBeNull();
    expect(new FileHistory(join(dir, "another.db")).list("workspace", "/file")).toEqual([]);
    if (process.platform !== "win32") {
      expect((await stat(state + ".file-history")).mode & 0o777).toBe(0o700);
      expect((await stat(join(state + ".file-history", "revisions.sqlite"))).mode & 0o777).toBe(0o600);
    }

    const big = "x".repeat(revisionBytes);
    history.record("workspace", "/ignored", [{ text: big + "x", savedAt: 25 }, { text: "\0", savedAt: 26 }]);
    expect(reopened.list("workspace", "/ignored")).toEqual([]);
    history.record("other", "/oldest", [{ text: big, savedAt: 0 }]);
    fillHistoryToCapacity(history);
    expect(reopened.list("workspace", "/file")).toEqual([]);
    expect(reopened.list("other", "/oldest")).toEqual([]);
    for (let batch = 0; batch < batchCount; batch++) {
      expect(reopened.list("other", `/file-${batch}`)).toHaveLength(revisionsPerBatch);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("guarded saves serialize and reject a changed file even if its timestamp is preserved", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebun-file-history-save-"));
  try {
    const path = join(dir, "text");
    const history = new FileHistory(join(dir, "state.db"));
    await writeFile(path, "original");
    await utimes(path, 1, 1);
    const mtime = (await stat(path)).mtimeMs;
    const outcomes = await Promise.allSettled([
      history.save({ workspace: "workspace", path }, { text: "first", mtimeMs: mtime }, () => true),
      history.save({ workspace: "workspace", path }, { text: "second", mtimeMs: mtime }, () => true),
    ]);
    expect(outcomes.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const saved = await Bun.file(path).text();
    const list = history.list("workspace", path);
    expect(list.map(({ id }) => history.read("workspace", path, id))).toEqual([saved, "original"]);

    await writeFile(path, "external");
    await utimes(path, 1, 1);
    await expect(history.save({ workspace: "workspace", path }, { text: "original", mtimeMs: mtime, expectedText: saved }, () => true)).rejects.toThrow();
    expect(await Bun.file(path).text()).toBe("external");
    expect(history.list("workspace", path)).toEqual(list);

    await history.save({ workspace: "workspace", path }, { text: "original", mtimeMs: mtime, expectedText: "external" }, () => true);
    expect(await Bun.file(path).text()).toBe("original");
    expect(history.list("workspace", path).slice(0, 2).map(({ id }) =>
      history.read("workspace", path, id))).toEqual(["original", "external"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("history and guarded edits read decoded text without treating a BOM as an editable character", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-file-history-format-"));
  try {
    const path = join(directory, "text");
    const history = new FileHistory(join(directory, "state.db"));
    const original = Buffer.from([0xef, 0xbb, 0xbf, 0x80, 0xe7]);
    await writeFile(path, original);
    const mtime = (await stat(path)).mtimeMs;
    const format = { encoding: "latin1", bom: true } as const;
    const savedAt = await history.save({ workspace: "project", path }, { text: "plain", mtimeMs: mtime, expectedText: "\u0080ç", format }, () => true);
    expect(history.list("project", path).map(({ id }) => history.read("project", path, id))).toEqual(["plain", "\u0080ç"]);
    await history.save({ workspace: "project", path }, { text: "\u0080ç", mtimeMs: savedAt, expectedText: "plain", format }, () => true);
    expect(Buffer.from(await Bun.file(path).arrayBuffer())).toEqual(original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
