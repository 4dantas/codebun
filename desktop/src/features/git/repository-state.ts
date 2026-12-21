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

export async function readOperation({ git }: Commands): Promise<Operation | undefined> {
  const gitDirectory = (await git(["rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
  const isPresent = (path: string) => isGitStatePresent(join(gitDirectory, path));
  if (await isPresent("rebase-merge") || await isPresent("rebase-apply/rebasing")) return "rebase";
  if (await isPresent("MERGE_HEAD")) return "merge";
  if (await isPresent("CHERRY_PICK_HEAD")) return "cherry-pick";
  if (await isPresent("REVERT_HEAD")) return "revert";
  const todo = await readFile(join(gitDirectory, "sequencer", "todo"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  if (todo.startsWith("pick ")) return "cherry-pick";
  if (todo.startsWith("revert ")) return "revert";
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
