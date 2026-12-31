import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Commands } from "./commands";
import type { Operation, Tracking } from "./shared";

async function isGitStatePresent(path: string) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

const operationMarkers: [marker: string, operation: Operation][] = [
  ["rebase-merge", "rebase"],
  ["rebase-apply/rebasing", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
];

async function readSequencerOperation(gitDirectory: string): Promise<Operation | undefined> {
  const todo = await readFile(join(gitDirectory, "sequencer", "todo"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  if (todo.startsWith("pick ")) return "cherry-pick";
  if (todo.startsWith("revert ")) return "revert";
}

export async function readOperation({ git }: Commands): Promise<Operation | undefined> {
  const gitDirectory = (await git(["rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
  for (const [marker, operation] of operationMarkers)
    if (await isGitStatePresent(join(gitDirectory, marker))) return operation;
  return readSequencerOperation(gitDirectory);
}

export async function readUpstream({ git }: Commands) {
  const upstream = await git(["rev-parse", "--symbolic-full-name", "@{upstream}"], [0, 128]);
  return upstream.startsWith("refs/") ? upstream.trim() : undefined;
}

export async function readTracking(commands: Commands): Promise<Tracking | undefined> {
  const upstream = await readUpstream(commands);
  if (!upstream) return undefined;
  const counts = await commands.git(["rev-list", "--left-right", "--count", `HEAD...${upstream}`, "--"]);
  const [ahead, behind] = counts.trim().split(/\s+/).map(Number);
  return { ahead: ahead!, behind: behind! };
}
