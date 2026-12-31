import type { Handlers } from "../api/host";
import type { ChangedRange, RepositoryMark } from "../api/repository-reader";
import type { Requests } from "./shared";
import { join } from "node:path";
import { repositoryMarkOf } from "./status-parsing";
import { type GitSession, availableFolders } from "./session";
import { inRepositoryOf } from "./file-repository";
import { blameOfLine, committedText, rangesOfFile } from "./file-history";

async function readRepositoryStatus({ commands, queries }: GitSession) {
  const top = await commands.root().catch(() => undefined);
  if (!top) return null;
  const [branch, files] = await Promise.all([
    queries.symbolicBranch(),
    queries.changes(true),
  ]);
  const marks: Record<string, RepositoryMark> = Object.create(null);
  const ignored: string[] = [];
  for (const change of files) {
    const file = join(top, change.path.replace(/\/$/, ""));
    if (change.index === "!" && change.worktree === "!") ignored.push(file);
    else marks[file] = repositoryMarkOf(change);
  }
  return { branch, marks, ignored };
}

export function createEditorHandlers(session: GitSession) {
  const { context, guards, commands } = session;

  return {
    repositoryStatus: ({ root: path }) => {
      const folder = availableFolders(context).find(
        (candidate) => candidate.path === path,
      );
      if (!folder) return null;
      return commands.runInFolder(folder.path, () => readRepositoryStatus(session));
    },
    repositoryRanges: async ({ file, base }) => {
      if (base !== "HEAD" && base !== "index") return [];
      return inRepositoryOf<ChangedRange[]>(session, { file, fallback: [] }, (target) =>
        rangesOfFile(session, target, base),
      );
    },
    gitHeadText: async ({ file }) =>
      inRepositoryOf(session, { file, fallback: null }, (target) => committedText(session, target)),
    gitBlameLine: async ({ file, head: commit, line }) => {
      if (!Number.isSafeInteger(line) || line < 1) return null;
      const revision = guards.requireCommitHash(commit);
      return inRepositoryOf(session, { file, fallback: null }, (target) =>
        blameOfLine(session, { target, revision, line }),
      );
    },
  } satisfies Partial<Handlers<Requests>>;
}
