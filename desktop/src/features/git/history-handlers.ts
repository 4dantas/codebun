import type { Handlers } from "../api/host";
import type { Commit, Requests } from "./shared";
import { nonEmptyLines } from "./status-parsing";
import { patchFormatArgs } from "./commands";
import { listStashes, runStashAction } from "./stash-actions";
import type { GitSession } from "./session";

const commitFormat = "%H%x00%an%x00%aI%x00%s";

function readHistoryCommit([hash, author, date, subject]: string[]): Commit {
  return { hash: hash!, author: author!, date: date!, subject: subject! };
}

function readFollowedHistory(output: string): Commit[] {
  const fields = output.split("\0");
  const commits: Commit[] = [];
  let index = 1;
  while (fields[index]) {
    const commit = readHistoryCommit(fields.slice(index, index + 4));
    index += 4;
    const path = fields[index]?.replace(/^\n/, "");
    if (path) commit.path = path;
    while (fields[index]) index++;
    index++;
    commits.push(commit);
  }
  return commits;
}

async function pathsInCommit(
  { commands, queries }: GitSession,
  hash: string,
  path?: string,
) {
  if (!path) return [];
  const repositoryPath = await queries.requirePathInRepository(path);
  const statuses = await commands.git([
    "show", "--format=", "--name-status", "-z", "--find-renames",
    "--diff-merges=first-parent", hash,
  ]);
  const fields = statuses.split("\0");
  const renamedAt = fields.findIndex(
    (field, index) => /^R\d+$/.test(field) && fields[index + 2] === repositoryPath,
  );
  return renamedAt < 0 ? [repositoryPath] : [fields[renamedAt + 1]!, repositoryPath];
}

async function readHistory({ commands, queries }: GitSession, path?: string) {
  if (!(await queries.head())) return [];
  if (path) {
    const repositoryPath = await queries.requirePathInRepository(path);
    const output = await commands.git([
      "log", "-n", "100", `--format=%x00${commitFormat}`,
      "--name-only", "-z", "--follow", "--", repositoryPath,
    ]);
    return readFollowedHistory(output);
  }
  const output = await commands.git(["log", "-n", "100", `--format=${commitFormat}`, "--"]);
  return nonEmptyLines(output).map((line) => readHistoryCommit(line.split("\0")));
}

async function showCommit(session: GitSession, { hash, path }: Requests["show"]["input"]) {
  const commit = session.guards.requireCommitHash(hash);
  return session.commands.git([
    "show",
    ...patchFormatArgs,
    "--diff-merges=first-parent",
    "--format=",
    commit,
    "--",
    ...(await pathsInCommit(session, commit, path)),
  ]);
}

export function createHistoryHandlers(session: GitSession) {
  const { commands, queries, runMutation } = session;
  const { git } = commands;

  return {
    history: ({ path }) => readHistory(session, path),
    show: (input) => showCommit(session, input),
    headMessage: async () =>
      (await queries.head()) ? (await git(["log", "-1", "--format=%B", "HEAD", "--"])).trim() : "",
    blame: async ({ path }) =>
      git(["blame", "--date=short", "--", await queries.requirePathInRepository(path)]),
    stashes: () => listStashes(session),
    stash: (input) => runMutation("stash", () => runStashAction(session, input)),
  } satisfies Partial<Handlers<Requests>>;
}
