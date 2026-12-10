import type { ChangedRange, RepositoryMark } from "../api/repository-reader";
import type { Change, LineBlame } from "./shared";

export function parseStatus(text: string): Change[] {
  const fields = text.split("\0");
  const changes: Change[] = [];
  for (let index = 0; index < fields.length; index++) {
    const entry = fields[index]!;
    if (entry.length < 4) continue;
    const indexStatus = entry[0]!;
    const worktreeStatus = entry[1]!;
    const statusCode = indexStatus + worktreeStatus;
    changes.push({
      path: entry.slice(3),
      oldPath: /[RC]/.test(statusCode) ? fields[++index] : undefined,
      index: indexStatus,
      worktree: worktreeStatus,
      conflict:
        indexStatus === "U" ||
        worktreeStatus === "U" ||
        statusCode === "AA" ||
        statusCode === "DD",
    });
  }
  return changes;
}

export function repositoryMarkOf(change: Change): RepositoryMark {
  const statusCode = change.index + change.worktree;
  if (statusCode === "??") return "U";
  if (change.conflict) return "!";
  if (statusCode.includes("D")) return "D";
  if (statusCode.includes("A")) return "A";
  if (statusCode.includes("R")) return "R";
  return "M";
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
