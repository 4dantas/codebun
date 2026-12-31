import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { git } from "../process/process";
import type { FileState } from "./tree-file-state";

async function pathsOutsideSparseCheckout(repository: string): Promise<Set<string>> {
  const indexEntries = (await git(repository, ["ls-files", "-z", "-t"])).toString();
  return new Set(
    indexEntries
      .split("\0")
      .filter((line) => line.startsWith("S "))
      .map((line) => line.slice(2)),
  );
}
interface TreeDiff {
  repository: string;
  currentTree: string;
  targetTree: string;
}

export async function inspectTreeChanges(
  { repository, currentTree, targetTree }: TreeDiff,
  entries: { path: string; mode: string }[],
  originalStates: FileState[],
) {
  const trackedPaths = new Set(
    (
      await git(repository, [
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        currentTree,
      ])
    )
      .toString()
      .split("\0"),
  );
  const files = await Promise.all(
    entries.map(async ({ path, mode }) => {
      if (mode === "000000")
        return { path, kind: "missing" as const, hash: "missing" };
      const bytes = await git(repository, [
        `--attr-source=${targetTree}`,
        "cat-file",
        "--filters",
        `${targetTree}:${path}`,
      ]);
      return {
        path,
        kind: mode === "120000" ? ("symlink" as const) : ("file" as const),
        mode: mode === "100755" ? 0o755 : 0o644,
        content: bytes.toString("base64"),
        hash: "",
      };
    }),
  );
  const shadowed = await findShadowedPaths(repository, originalStates, trackedPaths);
  return { files, shadowed };
}

export async function readChangedTreeEntries(repository: string, currentTree: string, target: string) {
  const diffFields = (
    await git(repository, [
      "diff-tree",
      "-r",
      "-z",
      "--no-renames",
      currentTree,
      target,
    ])
  )
    .toString()
    .split("\0");
  const skippedPaths = await pathsOutsideSparseCheckout(repository);
  const entries: { path: string; mode: string }[] = [];
  for (let i = 0; i + 1 < diffFields.length; i += 2) {
    const [originalMode, targetMode] = diffFields[i]!.slice(1).split(" ");
    const path = diffFields[i + 1]!;
    if (originalMode !== "160000" && targetMode !== "160000" && !skippedPaths.has(path))
      entries.push({ path, mode: targetMode! });
  }
  return entries;
}

async function findShadowedPaths(
  repository: string,
  originalStates: FileState[],
  tracked: Set<string>,
): Promise<string[]> {
  const shadowed: string[] = [];
  async function ignoredBelow(path: string): Promise<void> {
    const entries = await readdir(resolve(repository, path), {
      withFileTypes: true,
    });
    if (!entries.length) shadowed.push(path);
    for (const entry of entries) {
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory()) await ignoredBelow(child);
      else if (!tracked.has(child)) shadowed.push(child);
    }
  }
  for (const original of originalStates) {
    if (original.kind === "directory") await ignoredBelow(original.path);
    else if (original.kind !== "missing" && !tracked.has(original.path))
      shadowed.push(original.path);
  }
  return shadowed;
}
