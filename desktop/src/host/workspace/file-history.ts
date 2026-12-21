import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, constants, lstatSync, mkdirSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { TextFormat } from "../../../../src/domain/workspace-files";
import { decodeFileText } from "../../../../src/adapters/workspace/text-format";
import { fileChangedOnDisk, saveFile } from "../../../../src/adapters/workspace/files";
import type { FileRevision } from "../../contracts/file-history";
import { saveDocumentCopy } from "../documents";

const maxText = 256 * 1024;
const maxPerFile = 20;
const maxRevisions = 1000;
const maxBytes = 32 * 1024 * 1024;

export class FileHistory {
  private static writes = new Map<string, Promise<unknown>>();

  constructor(private statePath: string) {}

  private database<T>(run: (db: Database) => T): T {
    const directory = `${this.statePath}.file-history`;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error("Invalid file history directory");
    chmodSync(directory, 0o700);
    const file = join(directory, "revisions.sqlite");
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error("Invalid file history database");
    const db = new Database(file);
    try {
      chmodSync(file, 0o600);
      db.exec(`PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS revisions (
          id TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL, path TEXT NOT NULL,
          savedAt INTEGER NOT NULL, size INTEGER NOT NULL, text TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS revisions_by_file ON revisions (workspace, path);`);
      return run(db);
    } finally {
      db.close();
    }
  }

  list(workspace: string, path: string): FileRevision[] {
    return this.database((db) => db.query<FileRevision, [string, string]>(
      `SELECT id, savedAt, size FROM revisions WHERE workspace = ? AND path = ?
       ORDER BY rowid DESC LIMIT ${maxPerFile}`,
    ).all(workspace, path));
  }

  read(workspace: string, path: string, id: string): string | null {
    return this.database((db) => db.query<{ text: string }, [string, string, string]>(
      "SELECT text FROM revisions WHERE workspace = ? AND path = ? AND id = ?",
    ).get(workspace, path, id)?.text ?? null);
  }

  record(workspace: string, path: string, versions: { text: string; savedAt: number }[]) {
    this.database((db) => db.transaction(() => {
      let latest = db.query<{ text: string }, [string, string]>(
        "SELECT text FROM revisions WHERE workspace = ? AND path = ? ORDER BY rowid DESC LIMIT 1",
      ).get(workspace, path)?.text;
      const insert = db.query("INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?)");
      for (const { text, savedAt } of versions) {
        const size = Buffer.byteLength(text);
        if (text === latest || size > maxText || text.includes("\0")) continue;
        insert.run(randomUUID(), workspace, path, Math.floor(savedAt), size, text);
        latest = text;
      }
      db.run(`DELETE FROM revisions WHERE rowid IN (
        SELECT rowid FROM revisions WHERE workspace = ? AND path = ?
        ORDER BY rowid DESC LIMIT -1 OFFSET ${maxPerFile}
      )`, [workspace, path]);
      db.exec(`DELETE FROM revisions WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid, sum(size) OVER (ORDER BY rowid DESC) AS bytes,
            row_number() OVER (ORDER BY rowid DESC) AS position FROM revisions
        ) WHERE bytes > ${maxBytes} OR position > ${maxRevisions}
      )`);
    }).immediate());
  }

  save(workspace: string, path: string, text: string, mtimeMs: number, allowed: (real: string) => boolean, { expectedText, format }: { expectedText?: string; format?: TextFormat } = {}) {
    return this.serialize(path, async () => {
      const guarded = expectedText !== undefined;
      const target = await historyTarget(path, allowed).catch((error) => {
        if (guarded) throw error;
        return undefined;
      });
      const before = target ? await savedText(target, mtimeMs).catch((error) => {
        if (guarded) throw error;
        return undefined;
      }) : undefined;
      if (guarded && (before?.text !== expectedText ||
        !target || await realpath(path) !== target)) throw fileChangedOnDisk();
      const savedAt = await saveFile(path, text, mtimeMs, format ?? before?.format);
      if (target && await historyTarget(path, allowed).catch(() => undefined) === target) {
        const versions = [{ text, savedAt }];
        if (before !== undefined) versions.unshift({ text: before.text, savedAt: mtimeMs });
        try { this.record(workspace, path, versions); } catch {}
      }
      return savedAt;
    });
  }

  saveAs(workspace: string, path: string, text: string, copy: { source: string; format?: TextFormat }) {
    return this.serialize(path, async () => {
      const savedCopy = await saveDocumentCopy(path, text, copy);
      try {
        if (await historyTarget(path, (target) => target === path))
          this.record(workspace, path, [{ text, savedAt: savedCopy.mtimeMs }]);
      } catch {}
      return savedCopy;
    });
  }

  private async serialize<T>(path: string, write: () => Promise<T>): Promise<T> {
    const lock = await realpath(path).catch(async () => {
      const parent = await realpath(dirname(path)).catch(() => dirname(path));
      return join(parent, basename(path));
    });
    const previous = FileHistory.writes.get(lock);
    const pending = previous ? previous.then(write, write) : write();
    FileHistory.writes.set(lock, pending);
    const clear = () => {
      if (FileHistory.writes.get(lock) === pending) FileHistory.writes.delete(lock);
    };
    void pending.then(clear, clear);
    return pending;
  }
}

export async function historyTarget(path: string, allowed: (real: string) => boolean) {
  const target = await realpath(path);
  if (allowed(target) && (await lstat(target)).isFile()) return target;
}

async function savedText(path: string, mtimeMs: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.mtimeMs !== mtimeMs || before.size > maxText) return;
    const bytes = Buffer.alloc(before.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const after = await file.stat();
    if (bytesRead !== bytes.length || after.ctimeMs !== before.ctimeMs ||
      after.mtimeMs !== mtimeMs || after.size !== bytes.length || bytes.includes(0)) return;
    return decodeFileText(bytes);
  } finally {
    await file.close();
  }
}
