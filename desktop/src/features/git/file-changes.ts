import type { Change, Requests } from "./shared";
import type { GitSession } from "./session";
import { discardFile } from "./discard-file";
import { hasConflictMarkers } from "./conflict-markers";

type ChangeInput = Requests["change"]["input"];

const pathsOf = (change: Change) => [
  change.path,
  ...(change.oldPath ? [change.oldPath] : []),
];

const isUnstageableSubmodule = (change: Change) =>
  change.kind === "submodule" && !change.hasSubmoduleCommitChange && !change.conflict;

async function stage({ guards, commands }: GitSession, change: Change, confirmed?: boolean) {
  if (change.kind === "nestedRepository" || isUnstageableSubmodule(change))
    return guards.fail("unsupportedRepositoryChange");
  if (await hasConflictMarkers(commands, change)) guards.requireConfirmation(confirmed);
  await commands.git(["add", "-A", "--", ...pathsOf(change)]);
}

async function unstage({ guards, commands, queries }: GitSession, change: Change) {
  if (change.kind === "nestedRepository") return guards.fail("unsupportedRepositoryChange");
  if (await queries.head())
    await commands.git(["restore", "--staged", "--", ...pathsOf(change)]);
  else await commands.git(["rm", "--cached", "--", change.path]);
}

export async function changeFile(
  session: GitSession,
  { path, action, expected, confirmed, permanent }: ChangeInput,
) {
  const change = await session.queries.requireSelectedChange(path);
  if (action === "stage") return stage(session, change, confirmed);
  if (action === "unstage") return unstage(session, change);
  if (action !== "discard") return session.guards.fail("invalidAction");
  session.guards.requireConfirmation(confirmed);
  return discardFile(session, change, expected, permanent);
}

export async function applyHunk(
  { guards, commands, queries }: GitSession,
  { path, staged, index, expected }: Requests["hunk"]["input"],
) {
  guards.requireBoolean(staged);
  const fresh = await queries.diff(path, staged === true);
  if (fresh.patch !== expected) guards.fail("refreshDiff");
  if (!Number.isInteger(index) || index < 0 || !fresh.hunks[index])
    guards.fail("invalidHunk");
  const reverseFlags = staged ? ["--reverse"] : [];
  const args = ["apply", "--cached", ...reverseFlags, "--whitespace=nowarn"];
  const options = { input: fresh.hunks[index]! };
  await commands.git([...args, "--check", "-"], undefined, options);
  await commands.git([...args, "-"], undefined, options);
}
