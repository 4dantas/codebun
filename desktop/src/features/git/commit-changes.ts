import type { Requests } from "./shared";
import type { GitSession } from "./session";
import { readOperation } from "./repository-state";

type CommitInput = Requests["commit"]["input"];

const isCommitMessage = (message: unknown) =>
  typeof message === "string" && Boolean(message.trim()) && !message.includes("\0");

async function requireAmendableHead(
  { guards, queries }: GitSession,
  { amend, amendedHead, confirmed }: CommitInput,
) {
  guards.requireBoolean(amend);
  if (!amend) return;
  guards.requireConfirmation(confirmed);
  if (amendedHead !== (await queries.head())) guards.fail("amendedHeadChanged");
}

async function requireCommittableRepository(
  { guards, commands, queries }: GitSession,
  amend: boolean,
) {
  const operation = await readOperation(commands);
  if (operation && (operation !== "merge" || amend)) guards.fail("continueOperation");
  if ((await queries.changes()).some((change) => change.conflict))
    guards.fail("commitConflict");
}

export async function commitStagedChanges(session: GitSession, input: CommitInput) {
  const { message, amend } = input;
  await requireAmendableHead(session, input);
  if (!isCommitMessage(message)) session.guards.fail("commitMessage");
  await requireCommittableRepository(session, amend);
  await session.commands.git(["commit", ...(amend ? ["--amend"] : []), "-m", message]);
}
