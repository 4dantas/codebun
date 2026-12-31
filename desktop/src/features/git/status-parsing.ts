import type { ChangedRange, RepositoryMark } from "../api/repository-reader";
import type { Change, LineBlame } from "./shared";

const namedRepositoryMarks = ["D", "A", "R"] as const;

export function repositoryMarkOf(change: Change): RepositoryMark {
  const statusCode = change.index + change.worktree;
  if (statusCode === "??") return "U";
  if (change.conflict) return "!";
  return namedRepositoryMarks.find((mark) => statusCode.includes(mark)) ?? "M";
}

export function parseBlame(text: string): LineBlame | null {
  if (!text || /^0{40}/.test(text)) return null;
  const header = (name: string) =>
    new RegExp(`^${name} (.*)$`, "m").exec(text)?.[1];
  const author = header("author");
  const time = Number(header("author-time"));
  const summary = header("summary") ?? "";
  if (author === undefined || !Number.isFinite(time)) return null;
  return {
    hash: text.slice(0, text.indexOf(" ")),
    author,
    mail: header("author-mail")?.replace(/^<|>$/g, "") ?? "",
    time,
    summary,
    message: summary,
  };
}

export function changedRanges(patch: string): ChangedRange[] {
  const hunkHeaders = patch.matchAll(
    /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
  );
  return [...hunkHeaders].map(
    ([, removedCount = "1", startLine, addedCount = "1"]) =>
      addedCount === "0"
        ? { line: Math.max(Number(startLine), 1), count: 1, kind: "deleted" }
        : {
            line: Number(startLine),
            count: Number(addedCount),
            kind: removedCount === "0" ? "added" : "modified",
          },
  );
}

export function splitHunks(patch: string): string[] {
  const firstHunkAt = patch.indexOf("\n@@ ");
  const cannotApplyByHunk =
    /^(?:rename |copy |old mode |new mode |Binary files|GIT binary patch)/m;
  if (firstHunkAt < 0 || cannotApplyByHunk.test(patch)) return [];
  const fileHeader = patch.slice(0, firstHunkAt + 1);
  const hunks = patch
    .slice(firstHunkAt + 1)
    .split(/(?=^@@ )/m)
    .filter(Boolean);
  if (/^(new file|deleted file) mode/m.test(fileHeader) && hunks.length !== 1)
    return [];
  return hunks.map((hunk) => fileHeader + hunk);
}

export const nonEmptyLines = (output: string) =>
  output.trim().split("\n").filter(Boolean);

function readUnindexedChange(entry: string): Change {
  const path = entry.slice(2);
  const mark = entry[0]!;
  return {
    path, index: mark, worktree: mark, conflict: false,
    kind: mark === "?" && path.endsWith("/") ? "nestedRepository" : undefined,
  };
}

const headerSizeOf = (entry: string) =>
  entry.startsWith("2 ") ? 9 : entry.startsWith("u ") ? 10 : 8;

function readIndexedChange(entry: string, readRenameSource: () => string): Change | undefined {
  const headerSize = headerSizeOf(entry);
  const header = entry.split(" ", headerSize);
  if (header.length !== headerSize) return;
  const [record, status, submodule] = header;
  const path = entry.slice(header.join(" ").length + 1);
  const isSubmodule = submodule!.startsWith("S") || header.slice(3, 6).includes("160000");
  return {
    path,
    oldPath: record === "2" ? readRenameSource() : undefined,
    index: status![0]!.replace(".", " "),
    worktree: status![1]!.replace(".", " "),
    conflict: record === "u",
    kind: isSubmodule ? "submodule" : undefined,
    hasSubmoduleCommitChange: isSubmodule && (submodule![1] === "C" || status![1] === "D"),
  };
}

export function parseWorkingTreeStatus(output: string): Change[] {
  const fields = output.split("\0");
  const changes: Change[] = [];
  for (let index = 0; index < fields.length; index++) {
    const entry = fields[index]!;
    const isUnindexed = entry.startsWith("? ") || entry.startsWith("! ");
    const change = isUnindexed
      ? readUnindexedChange(entry)
      : readIndexedChange(entry, () => fields[++index]!);
    if (change) changes.push(change);
  }
  return changes;
}
