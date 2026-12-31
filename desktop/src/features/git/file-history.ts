import { sep } from "node:path";
import { changedRanges, parseBlame } from "./status-parsing";
import type { GitSession } from "./session";

interface BlamedLine {
  target: string;
  revision: string;
  line: number;
}

export async function rangesOfFile(
  { commands, queries }: GitSession,
  target: string,
  base: "HEAD" | "index",
) {
  const isAgainstHead = base === "HEAD";
  if (isAgainstHead && !(await queries.head())) return [];
  const args = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "-U0",
    ...(isAgainstHead ? ["HEAD"] : []),
  ];
  const patch = await commands.git([...args, "--", target]);
  if (isAgainstHead && /^new file mode /m.test(patch)) {
    const oldPath = await queries.renamedFrom(target);
    if (oldPath)
      return changedRanges(
        await commands.git([...args, "--find-renames", "--", oldPath, target]),
      );
  }
  return changedRanges(patch);
}

async function blobAt({ commands }: GitSession, commit: string, path: string) {
  const object = `${commit}:${path.split(sep).join("/")}`;
  const [type] = (await commands.git(["cat-file", "-t", object], [0, 128])).split("\n");
  return type === "blob" ? commands.git(["cat-file", "blob", object]) : undefined;
}

const textAtHead = (head: string, text: string | undefined) =>
  text === undefined || text.includes("\0") ? null : { head, text };

export async function committedText(session: GitSession, target: string) {
  const { commands, queries } = session;
  const commit = await queries.head();
  if (!commit) return null;
  const text = await blobAt(session, commit, target);
  if (text !== undefined) return textAtHead(commit, text);
  if (!(await commands.git(["ls-files", "--", target]))) return null;
  const oldPath = await queries.renamedFrom(target);
  return textAtHead(commit, oldPath ? await blobAt(session, commit, oldPath) : "");
}

export async function blameOfLine(
  { commands, queries }: GitSession,
  { target, revision, line }: BlamedLine,
) {
  const blame = (path: string) =>
    commands.git(
      ["blame", "--porcelain", "-L", `${line},${line}`, revision, "--", path],
      [0, 128],
    );
  let output = await blame(target);
  if (!output) {
    const oldPath = await queries.renamedFrom(target);
    if (oldPath) output = await blame(oldPath);
  }
  const found = parseBlame(output);
  if (found) {
    const fullMessage = await commands.git(["show", "-s", "--format=%B", found.hash], [0, 128]);
    found.message = fullMessage.trim() || found.summary;
  }
  return found;
}
