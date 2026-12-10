import { clipMentionText, mentionTextLimit } from "../api/mention-text";

type Git = (args: string[]) => Promise<string>;

export async function changesContent(git: Git) {
  const diffArgs = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
  const patch = await git([...diffArgs, "HEAD"]).catch(() => git(diffArgs));
  const untracked = (
    await git(["ls-files", "--others", "--exclude-standard"])
  ).trim();
  const text = [patch.trim(), untracked && `Untracked files:\n${untracked}`]
    .filter(Boolean)
    .join("\n\n");
  return `Working tree changes\n\n${clipMentionText(text || "(no changes)", mentionTextLimit, "head")}`;
}

async function defaultBranch(git: Git) {
  const remote = await git([
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]).then(
    (name) => name.trim(),
    () => "",
  );
  if (remote) return remote;
  for (const name of ["main", "master"])
    if (
      await git([
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${name}`,
      ]).then(
        () => true,
        () => false,
      )
    )
      return name;
  throw new Error(
    "No default branch (main, master or origin/HEAD) to compare with.",
  );
}

export async function branchContent(git: Git) {
  const base = await defaultBranch(git);
  const current = (await git(["branch", "--show-current"])).trim() || "HEAD";
  const patch = await git([
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    `${base}...HEAD`,
  ]);
  return `Branch ${current} against ${base}\n\n${clipMentionText(patch.trim() || "(no differences)", mentionTextLimit, "head")}`;
}
