import { realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { Handlers } from "../api/host";
import type { ChangedRange, RepositoryMark } from "../api/repository-reader";
import type { Requests } from "./shared";
import { repositoryMarkOf, parseBlame, changedRanges } from "./status-parsing";
import { isInsideFolder } from "./repository-paths";
import { type GitSession, availableFolders } from "./session";

export function createEditorHandlers({
  context,
  guards,
  commands,
  queries,
}: GitSession) {
  const { runInFolder, root, git } = commands;
  const { head, changes, symbolicBranch, renamedFrom } = queries;

  const inRepositoryOf = async <T>(
    file: string,
    fallback: T,
    work: (top: string, target: string) => Promise<T>,
  ): Promise<T> => {
    if (typeof file !== "string" || !isAbsolute(file) || file.includes("\0"))
      return fallback;
    const path = resolve(file);
    const folder = availableFolders(context)
      .filter((candidate) => isInsideFolder(path, candidate.path))
      .sort((shorter, longer) => longer.path.length - shorter.path.length)[0];
    if (!folder) return fallback;
    const [parent, workspaceRoot] = await Promise.all([
      realpath(dirname(path)).catch(() => undefined),
      realpath(folder.path).catch(() => undefined),
    ]);
    if (!parent || !workspaceRoot || !isInsideFolder(parent, workspaceRoot))
      return fallback;
    return runInFolder(parent, async () => {
      const top = await root().catch(() => undefined);
      if (!top || !isInsideFolder(parent, top)) return fallback;
      return work(top, relative(top, join(parent, basename(path))).split(sep).join("/"));
    });
  };

  const readRepositoryStatus = async () => {
    const top = await root().catch(() => undefined);
    if (!top) return null;
    const [branch, files] = await Promise.all([
      symbolicBranch(),
      changes(true),
    ]);
    const marks: Record<string, RepositoryMark> = Object.create(null);
    const ignored: string[] = [];
    for (const change of files) {
      const file = join(top, change.path.replace(/\/$/, ""));
      if (change.index === "!" && change.worktree === "!") ignored.push(file);
      else marks[file] = repositoryMarkOf(change);
    }
    return { branch, marks, ignored };
  };

  const rangesOfFile = async (target: string, base: "HEAD" | "index") => {
    if (base === "HEAD" && !(await head())) return [];
    const revisionArgs = base === "HEAD" ? ["HEAD"] : [];
    const args = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "-U0",
      ...revisionArgs,
    ];
    const patch = await git([...args, "--", target]);
    if (base === "HEAD" && /^new file mode /m.test(patch)) {
      const oldPath = await renamedFrom(target);
      if (oldPath)
        return changedRanges(
          await git([...args, "--find-renames", "--", oldPath, target]),
        );
    }
    return changedRanges(patch);
  };

  const blobAt = async (commit: string, path: string) => {
    const object = `${commit}:${path.split(sep).join("/")}`;
    const [type] = (await git(["cat-file", "-t", object], [0, 128])).split(
      "\n",
    );
    return type === "blob" ? git(["cat-file", "blob", object]) : undefined;
  };

  const committedText = async (target: string) => {
    const commit = await head();
    if (!commit) return null;
    let text = await blobAt(commit, target);
    if (text === undefined) {
      if (!(await git(["ls-files", "--", target]))) return null;
      const oldPath = await renamedFrom(target);
      text = oldPath ? await blobAt(commit, oldPath) : "";
    }
    return text === undefined || text.includes("\0")
      ? null
      : { head: commit, text };
  };

  const blameOfLine = async (
    target: string,
    revision: string,
    line: number,
  ) => {
    const blame = (path: string) =>
      git(
        ["blame", "--porcelain", "-L", `${line},${line}`, revision, "--", path],
        [0, 128],
      );
    let output = await blame(target);
    if (!output) {
      const oldPath = await renamedFrom(target);
      if (oldPath) output = await blame(oldPath);
    }
    const found = parseBlame(output);
    if (found) {
      const fullMessage = await git(
        ["show", "-s", "--format=%B", found.hash],
        [0, 128],
      );
      found.message = fullMessage.trim() || found.summary;
    }
    return found;
  };

  return {
    repositoryStatus: ({ root: path }) => {
      const folder = availableFolders(context).find(
        (candidate) => candidate.path === path,
      );
      if (!folder) return null;
      return runInFolder(folder.path, readRepositoryStatus);
    },
    repositoryRanges: async ({ file, base }) => {
      if (base !== "HEAD" && base !== "index") return [];
      return inRepositoryOf<ChangedRange[]>(file, [], (_, target) =>
        rangesOfFile(target, base),
      );
    },
    gitHeadText: async ({ file }) =>
      inRepositoryOf(file, null, (_, target) => committedText(target)),
    gitBlameLine: async ({ file, head: commit, line }) => {
      if (!Number.isSafeInteger(line) || line < 1) return null;
      const revision = guards.requireCommitHash(commit);
      return inRepositoryOf(file, null, (_, target) =>
        blameOfLine(target, revision, line),
      );
    },
  } satisfies Partial<Handlers<Requests>>;
}
