import { lstat, readlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { GitSession } from "./session";
import type { Change } from "./shared";

export async function prepareDiscard({ commands, guards }: GitSession, change: Change) {
  if (change.conflict) return guards.fail("discardConflict");
  if (change.kind) return guards.fail("unsupportedRepositoryChange");
  const absolute = join(await commands.root(), change.path);
  const stat = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (stat && !stat.isFile() && !stat.isSymbolicLink())
    return guards.fail("unsupportedRepositoryChange");
  const isUntracked = change.index === "?";
  const index = isUntracked ? "" : await commands.git(["ls-files", "--stage", "-z", "--", change.path]);
  const content = stat?.isSymbolicLink()
    ? await readlink(absolute, { encoding: "buffer" })
    : stat && await commands.git(["hash-object", "--no-filters", "--", change.path]);
  const expected = new Bun.CryptoHasher("sha256").update(JSON.stringify([index, stat?.mode, content])).digest("hex");
  return { expected, isUntracked, absolute };
}

export async function discardFile(
  session: GitSession, change: Change, expected?: string, permanent?: boolean,
): Promise<void | { needsPermanentConfirmation: true }> {
  const fresh = await prepareDiscard(session, change);
  if (fresh.expected !== expected) return session.guards.fail("refreshDiff");
  if (!fresh.isUntracked) {
    await session.commands.git(["restore", "--worktree", "--", change.path]);
    return;
  }
  if (permanent === true) await unlink(fresh.absolute);
  else {
    try {
      await session.context.trash(fresh.absolute);
    } catch {
      return { needsPermanentConfirmation: true };
    }
  }
}
