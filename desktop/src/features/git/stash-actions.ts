import type { Requests } from "./shared";
import type { GitSession } from "./session";
import { nonEmptyLines } from "./status-parsing";
import { patchFormatArgs } from "./commands";

type StashInput = Requests["stash"]["input"];

export async function listStashes({ commands }: GitSession) {
  const output = await commands.git(["stash", "list", "--format=%gd%x00%H%x00%gs"]);
  return nonEmptyLines(output).map((line) => {
    const [stashReference, hash, subject] = line.split("\0");
    return { stashReference: stashReference!, hash: hash!, subject: subject! };
  });
}

async function saveStash({ guards, commands, queries }: GitSession, message?: string) {
  if (!(await queries.changes()).length) guards.fail("noChanges");
  return commands.git([
    "stash",
    "push",
    "--include-untracked",
    "-m",
    message?.trim() || "CodeBun",
  ]);
}

async function requireSameStash({ guards, commands }: GitSession, stashRef: string, hash: string) {
  const current = await commands.git(["rev-parse", "--verify", "--quiet", stashRef], [0, 1, 128]);
  if (current.trim() !== hash) guards.fail("stashListChanged");
}

async function restoreStash(
  { guards, commands, queries }: GitSession,
  action: string,
  stashRef: string,
) {
  const hasConflicts = async () => (await queries.changes()).some((change) => change.conflict);
  const hadConflicts = await hasConflicts();
  try {
    return await commands.git(["stash", action, stashRef]);
  } catch (error) {
    if (!hadConflicts && (await hasConflicts()))
      return { warning: guards.messages().stashAppliedWithConflicts };
    throw error;
  }
}

function changeStash(session: GitSession, { action, confirmed }: StashInput, stashRef: string) {
  const { guards, commands } = session;
  switch (action) {
    case "show":
      return commands.git(["stash", "show", ...patchFormatArgs, "--patch", "--include-untracked", stashRef]);
    case "apply":
      return restoreStash(session, action, stashRef);
    case "pop":
      guards.requireConfirmation(confirmed);
      return restoreStash(session, action, stashRef);
    case "drop":
      guards.requireConfirmation(confirmed);
      return commands.git(["stash", action, stashRef]);
    default:
      return guards.fail("invalidAction");
  }
}

export async function runStashAction(session: GitSession, input: StashInput) {
  const { guards } = session;
  if (input.action === "save") return saveStash(session, input.message);
  const stashRef = guards.requireStashRef(input.stashReference);
  await requireSameStash(session, stashRef, guards.requireCommitHash(input.hash));
  return changeStash(session, input, stashRef);
}
