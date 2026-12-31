import { lstatSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { executeCommand, project } from "./commands.mjs";

export async function prepareProject(files) {
  await mkdir(project);
  for (const [path, contents] of Object.entries(files)) {
    if (
      path
        .split("/")
        .some(
          (part) => !part || [".", "..", ".git"].includes(part.toLowerCase()),
        )
    )
      throw new Error("Invalid project path");
    const absolute = join(project, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, Buffer.from(contents, "base64"), { flag: "wx" });
  }
  await executeGit(["init", "-q"]);
  await executeGit(["add", "-f", "."]);
  await executeGit([
    "-c",
    "user.name=CodeBun",
    "-c",
    "user.email=executor@localhost",
    "commit",
    "--allow-empty",
    "-qm",
    "snapshot",
  ]);
}

export function executeGit(argv, input) {
  return executeCommand(["git", ...argv], { cwd: project, input });
}

const attachmentsDirectory = ".codebun-attachments";
const absentMode = "000000";
const undecodableCharacter = "\uFFFD";
const pathsFromInput = ["--pathspec-from-file=-", "--pathspec-file-nul"];

function isAttachment(path) {
  return (
    path === attachmentsDirectory || path.startsWith(attachmentsDirectory + "/")
  );
}

function listPaths(paths) {
  return paths.map((path) => path + "\0").join("");
}

function isFileOrLink(absolute) {
  try {
    return !lstatSync(absolute).isDirectory();
  } catch {
    return false;
  }
}

async function stageProject(snapshotPaths) {
  await executeGit(["add", "-A"]);
  const present = snapshotPaths.filter((path) =>
    isFileOrLink(join(project, path)),
  );
  if (present.length)
    await executeGit(
      ["--literal-pathspecs", "add", "--force", ...pathsFromInput],
      listPaths(present),
    );
  return (await executeGit(["write-tree"])).trim();
}

export async function recordProjectBaseline(files, snapshotCommit) {
  const snapshotPaths = Object.keys(files);
  return {
    snapshotPaths,
    snapshotCommit,
    preparedTree: await stageProject(snapshotPaths),
  };
}

async function readTreeChanges(fromTree, toTree) {
  const listing = await executeGit([
    "diff-tree",
    "-r",
    "-z",
    "--no-renames",
    fromTree,
    toTree,
  ]);
  const fields = listing.split("\0");
  const changes = new Map();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [modeBefore, modeAfter, idBefore, idAfter] = fields[index]
      .slice(1)
      .split(" ");
    changes.set(fields[index + 1], {
      before: { mode: modeBefore, id: idBefore },
      after: { mode: modeAfter, id: idAfter },
    });
  }
  return changes;
}

async function replaceIndexEntries(tree, entriesByPath) {
  await executeGit(["read-tree", tree]);
  if (!entriesByPath.size) return;
  const entries = [...entriesByPath].map(
    ([path, { mode, id }]) => `${mode} ${id}\t${path}\0`,
  );
  await executeGit(["update-index", "-z", "--index-info"], entries.join(""));
}

async function exposeEditsAsUnstaged(baseline, agentChanges, delivered) {
  const entriesBeforeEdits = new Map(
    [...agentChanges].map(([path, change]) => [
      path,
      delivered.get(path)?.before ?? change.after,
    ]),
  );
  await replaceIndexEntries(baseline.preparedTree, entriesBeforeEdits);
  const tree = (await executeGit(["write-tree"])).trim();
  const commit = await executeGit([
    "-c",
    "user.name=CodeBun",
    "-c",
    "user.email=executor@localhost",
    "commit-tree",
    tree,
    "-p",
    baseline.snapshotCommit,
    "-m",
    "baseline",
  ]);
  await executeGit(["update-ref", "HEAD", commit.trim()]);
  const added = [...delivered]
    .filter(
      ([, change]) =>
        change.before.mode === absentMode && change.after.mode !== absentMode,
    )
    .map(([path]) => path);
  if (added.length)
    await executeGit(
      [
        "--literal-pathspecs",
        "add",
        "--intent-to-add",
        "--force",
        ...pathsFromInput,
      ],
      listPaths(added),
    );
}

async function readDeliveredPatch(snapshotCommit) {
  const readPatch = () =>
    executeGit([
      "diff",
      "--cached",
      "--binary",
      "--no-renames",
      snapshotCommit,
    ]);
  const patch = await readPatch();
  if (!patch.includes(undecodableCharacter)) return patch;
  const attributes = join(project, ".git", "info", "attributes");
  const configured = await readFile(attributes, "utf8").catch(() => undefined);
  await mkdir(dirname(attributes), { recursive: true });
  await writeFile(attributes, `${configured ?? ""}\n* -diff\n`);
  try {
    return await readPatch();
  } finally {
    if (configured === undefined) await rm(attributes, { force: true });
    else await writeFile(attributes, configured);
  }
}

export async function collectProjectPatch(baseline) {
  const finalTree = await stageProject(baseline.snapshotPaths);
  const agentChanges = await readTreeChanges(baseline.preparedTree, finalTree);
  const changesSinceSnapshot = await readTreeChanges(
    baseline.snapshotCommit,
    finalTree,
  );
  const delivered = new Map();
  for (const path of agentChanges.keys()) {
    const change = changesSinceSnapshot.get(path);
    if (change && !isAttachment(path)) delivered.set(path, change);
  }
  const entriesAfterEdits = new Map(
    [...delivered].map(([path, change]) => [path, change.after]),
  );
  await replaceIndexEntries(baseline.snapshotCommit, entriesAfterEdits);
  const patch = delivered.size
    ? await readDeliveredPatch(baseline.snapshotCommit)
    : "";
  await exposeEditsAsUnstaged(baseline, agentChanges, delivered);
  return patch;
}
