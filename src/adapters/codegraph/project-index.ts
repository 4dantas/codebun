import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Database } from "bun:sqlite";
import { CodegraphError } from "./errors";

const sqliteHeaderBytes = 100;

export async function rootDirectory(root: string, home: string) {
  if (!root || !isAbsolute(root) || root.includes("\0"))
    throw new CodegraphError(
      "root",
      "An absolute project directory is required",
    );
  const path = await realpath(root).catch(() => undefined);
  const homePath = await realpath(home).catch(() => resolve(home));
  if (
    !path ||
    path === dirname(path) ||
    path === homePath ||
    !(await stat(path)).isDirectory()
  )
    throw new CodegraphError("root", "Select a project directory");
  const indexStat = await lstat(join(path, ".codegraph")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (indexStat && (!indexStat.isDirectory() || indexStat.isSymbolicLink()))
    throw new CodegraphError("root", "The index directory must not be a link");
  const db = await lstat(join(path, ".codegraph/codegraph.db")).catch(
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  if (db && (!db.isFile() || db.isSymbolicLink()))
    throw new CodegraphError(
      "root",
      "The index database must be a regular file",
    );
  return path;
}

export const foreignIndexMessage =
  "The existing .codegraph/codegraph.db is not a SQLite database. Preserve it elsewhere before retrying; it was not modified.";

export async function projectIndex(root: string) {
  const path = join(root, ".codegraph/codegraph.db");
  const file = await lstat(path).catch(() => undefined);
  const exists = file?.isFile() ?? false;
  const incomplete = {
    exists,
    complete: false,
    schemaAbsent: !exists || file?.size === 0,
    foreign: false,
  };
  if (!file?.isFile() || file.size === 0) return incomplete;
  if (file.size < sqliteHeaderBytes) return { ...incomplete, foreign: true };
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    if (
      !db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes'",
        )
        .get()
    )
      return { ...incomplete, schemaAbsent: true };
    const state = db
      .query("SELECT value FROM project_metadata WHERE key='index_state'")
      .get() as { value?: string } | null;
    return { ...incomplete, complete: state?.value === "complete" };
  } catch (error) {
    return (error as { code?: string }).code === "SQLITE_NOTADB"
      ? { ...incomplete, foreign: true }
      : incomplete;
  } finally {
    db?.close();
  }
}

export function initializationDetail(result: {
  code: number;
  stdout: string;
  stderr: string;
}) {
  const reason =
    result.code !== 0
      ? `CodeGraph initialization failed (exit ${result.code})`
      : "CodeGraph exited without a complete index";
  const output = (["stderr", "stdout"] as const).flatMap((name) => {
    const printed = stripVTControlCharacters(result[name])
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return printed ? [{ name, printed }] : [];
  });
  if (!output.length) return reason;
  const overhead =
    output.reduce((size, { name }) => size + name.length + 2, 0) +
    (output.length - 1) * 2;
  const limit = Math.floor(
    (300 - reason.length - 2 - overhead) / output.length,
  );
  return `${reason}: ${output.map(({ name, printed }) => `${name}: ${printed.slice(-limit)}`).join("; ")}`;
}
