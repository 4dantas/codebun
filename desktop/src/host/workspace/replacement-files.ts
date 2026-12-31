import { lstat, rename, rm, stat } from "node:fs/promises";
import { encodeFileText } from "../../../../src/adapters/workspace/text-format";
import type { TextFormat } from "../../../../src/domain/workspace-files";
import type { ReplacementPreview } from "../../contracts/replacements";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";

export type PreviewedFile = ReplacementPreview["files"][number];

export interface ReplacementPlan {
  preview: ReplacementPreview;
  absolutePaths: string[];
  formats: TextFormat[];
  isApplied: boolean;
}

export interface StagedReplacement {
  replacementPath: string;
  rollbackPath: string;
  replacementInode: number | bigint;
}

export async function readBoundedFile(path: string, maximumBytes: number) {
  const fileHandle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(maximumBytes + 1);
    let bytesCollected = 0;
    while (bytesCollected < buffer.length) {
      const { bytesRead } = await fileHandle.read(
        buffer,
        bytesCollected,
        buffer.length - bytesCollected,
        bytesCollected,
      );
      if (!bytesRead) break;
      bytesCollected += bytesRead;
    }
    return buffer.subarray(0, bytesCollected);
  } finally {
    await fileHandle.close();
  }
}
export const hasExpectedContents = async (path: string, text: string, format: TextFormat) => {
  const bytes = encodeFileText(text, format);
  return (
    (await readBoundedFile(path, bytes.length).catch(() => undefined))?.equals(
      bytes,
    ) === true
  );
};

export async function stageReplacement(
  path: string,
  file: PreviewedFile,
  { shouldUndo, format }: { shouldUndo: boolean; format: TextFormat },
) {
  const mode = (await stat(path)).mode;
  const directory = dirname(path);
  const stagedFile: StagedReplacement = {
    replacementPath: join(directory, `.codebun-replace-${crypto.randomUUID()}`),
    rollbackPath: join(directory, `.codebun-replace-${crypto.randomUUID()}`),
    replacementInode: 0,
  };
  try {
    stagedFile.replacementInode = await writeStagedFile(
      stagedFile.replacementPath,
      encodeFileText(shouldUndo ? file.before : file.after, format),
      mode,
    );
    await writeStagedFile(
      stagedFile.rollbackPath,
      encodeFileText(shouldUndo ? file.after : file.before, format),
      mode,
    );
    return stagedFile;
  } catch (error) {
    await Promise.allSettled([
      rm(stagedFile.replacementPath, { force: true }),
      rm(stagedFile.rollbackPath, { force: true }),
    ]);
    throw error;
  }
}

async function writeStagedFile(path: string, bytes: Buffer, mode: number) {
  const fileHandle = await open(path, "wx", 0o600);
  try {
    await fileHandle.writeFile(bytes);
    await fileHandle.chmod(mode & 0o7777);
    await fileHandle.sync();
    return (await fileHandle.stat()).ino;
  } finally {
    await fileHandle.close();
  }
}

export async function rollbackReplacements(
  plan: ReplacementPlan,
  stagedFiles: StagedReplacement[],
  writtenIndices: number[],
  shouldUndo: boolean,
) {
  for (const index of writtenIndices.reverse()) {
    const file = plan.preview.files[index]!;
    const path = plan.absolutePaths[index]!;
    const stagedFile = stagedFiles[index]!;
    const currentFile = await lstat(path).catch(() => undefined);
    if (
      currentFile?.ino !== stagedFile.replacementInode ||
      !(await hasExpectedContents(path, shouldUndo ? file.before : file.after, plan.formats[index]!))
    )
      continue;
    await rename(stagedFile.rollbackPath, path);
  }
}

export function replaceMatches(
  before: string,
  pattern: RegExp,
  replacement: string,
  interpretsReplacementPattern: boolean,
) {
  let count = 0;
  if (!interpretsReplacementPattern) {
    const after = before.replace(pattern, () => {
      count++;
      return replacement;
    });
    return { after, count };
  }
  const linesAndSeparators = before.split(/(\r?\n)/);
  for (let index = 0; index < linesAndSeparators.length; index += 2) {
    const line = linesAndSeparators[index]!;
    if (!line && index && index === linesAndSeparators.length - 1) break;
    const matchesInLine = line.match(pattern)?.length ?? 0;
    if (!matchesInLine) continue;
    count += matchesInLine;
    linesAndSeparators[index] = line.replace(pattern, replacement);
  }
  return { after: linesAndSeparators.join(""), count };
}
