import { lstat, open, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { decodeFileText, encodeFileText } from "../../../../src/adapters/workspace/text-format";
import type { TextFormat } from "../../../../src/domain/workspace-files";
import { isLocale } from "../../../../src/i18n";
import { textIn, type CoreKey } from "../../../../src/i18n/core";
import type {
  ReplacementPreview,
  ReplacementReceipt,
} from "../../contracts/replacements";
import { queryPattern, type TextOptions } from "./search";

const replacementLimits = {
  files: 100,
  bytes: 4_000_000,
  fileBytes: 1_000_000,
  plans: 4,
};
interface ReplacementPlan {
  preview: ReplacementPreview;
  absolutePaths: string[];
  formats: TextFormat[];
  isApplied: boolean;
}

interface StagedReplacement {
  replacementPath: string;
  rollbackPath: string;
  replacementInode: number | bigint;
}

type PreviewedFile = ReplacementPreview["files"][number];
async function readBoundedFile(path: string, maximumBytes: number) {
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
const hasExpectedContents = async (path: string, text: string, format: TextFormat) => {
  const bytes = encodeFileText(text, format);
  return (
    (await readBoundedFile(path, bytes.length).catch(() => undefined))?.equals(
      bytes,
    ) === true
  );
};

function replaceMatches(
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

export class Replacements {
  private plans = new Map<string, ReplacementPlan>();
  private isApplying = false;
  constructor(private locale: () => string = () => "en") {}
  private reject(
    key: Extract<CoreKey, `replacements.${string}`>,
    file = "",
  ): never {
    const locale = this.locale();
    throw new Error(textIn(isLocale(locale) ? locale : "en", key, { file }));
  }
  private async resolveReplaceablePath(root: string, relativeName: string) {
    if (isAbsolute(relativeName) || relativeName.split(/[\\/]/).includes(".."))
      this.reject("replacements.unsafe");
    const path = resolve(root, relativeName);
    if (!path.startsWith(root + sep) || (await lstat(path)).isSymbolicLink())
      this.reject("replacements.unsafe");
    const canonicalPath = await realpath(path);
    if (canonicalPath !== path || !canonicalPath.startsWith(root + sep))
      this.reject("replacements.unsafe");
    return path;
  }
  async preview(
    rootPath: string,
    query: string,
    replacement: string,
    relativeNames: string[],
    options: TextOptions = {},
  ): Promise<ReplacementPreview> {
    if (this.isApplying) this.reject("replacements.busy");
    this.validatePreviewRequest(query, replacement, relativeNames);
    const root = await realpath(rootPath);
    const preview: ReplacementPreview = {
      id: crypto.randomUUID(),
      root,
      query,
      replacement,
      files: [],
      replaced: 0,
    };
    const absolutePaths: string[] = [];
    const formats: TextFormat[] = [];
    const pattern = queryPattern(query, options, true);
    let previewBytes = 0;
    const seenPaths = new Set<string>();
    for (const relativeName of relativeNames) {
      const path = await this.resolveReplaceablePath(root, relativeName);
      if (seenPaths.has(path)) continue;
      seenPaths.add(path);
      const { format, ...file } = await this.previewFile(
        path,
        root,
        pattern,
        replacement,
        options,
      );
      previewBytes +=
        Buffer.byteLength(file.before) + Buffer.byteLength(file.after);
      if (previewBytes > replacementLimits.bytes)
        this.reject("replacements.large");
      if (!file.count || file.before === file.after) continue;
      preview.files.push(file);
      preview.replaced += file.count;
      absolutePaths.push(path);
      formats.push(format);
    }
    this.rememberPlan({ preview, absolutePaths, formats, isApplied: false });
    return structuredClone(preview);
  }

  private validatePreviewRequest(
    query: string,
    replacement: string,
    relativeNames: string[],
  ) {
    if (
      typeof query !== "string" ||
      query.length < 2 ||
      query.length > 200 ||
      /[\0\r\n]/.test(query) ||
      typeof replacement !== "string" ||
      !Array.isArray(relativeNames) ||
      !relativeNames.length ||
      relativeNames.some((name) => typeof name !== "string")
    )
      this.reject("replacements.invalid");
    if (
      relativeNames.length > replacementLimits.files ||
      replacement.length > replacementLimits.fileBytes
    )
      this.reject("replacements.large");
  }

  private async previewFile(
    path: string,
    root: string,
    pattern: RegExp,
    replacement: string,
    options: TextOptions,
  ): Promise<PreviewedFile & { format: TextFormat }> {
    const relativePath = relative(root, path);
    const { text: before, format } = await this.readReplaceableText(path, relativePath);
    const replaced = replaceMatches(before, pattern, replacement, options.regex === true);
    encodeFileText(replaced.after, format, this.locale());
    return { path: relativePath, before, format, ...replaced };
  }

  private async readReplaceableText(path: string, relativePath: string) {
    const fileStats = await stat(path);
    if (!fileStats.isFile() || fileStats.size > replacementLimits.fileBytes)
      this.reject("replacements.large");
    const sourceBytes = await readBoundedFile(path, replacementLimits.fileBytes);
    if (sourceBytes.length > replacementLimits.fileBytes)
      this.reject("replacements.large");
    if (sourceBytes.includes(0)) this.reject("replacements.encoding", relativePath);
    return decodeFileText(sourceBytes);
  }

  private rememberPlan(plan: ReplacementPlan) {
    if (this.plans.size >= replacementLimits.plans) {
      const evictedPlan =
        [...this.plans].find(([, plan]) => !plan.isApplied) ??
        this.plans.entries().next().value;
      if (evictedPlan) this.plans.delete(evictedPlan[0]);
    }
    this.plans.set(plan.preview.id, plan);
  }
  async latest(rootPath: string): Promise<ReplacementReceipt | undefined> {
    const root = await realpath(rootPath);
    const plan = [...this.plans.values()]
      .reverse()
      .find((plan) => plan.isApplied && plan.preview.root === root);
    return plan && this.planReceipt(plan);
  }
  private planReceipt({ preview }: ReplacementPlan): ReplacementReceipt {
    return {
      id: preview.id,
      root: preview.root,
      files: preview.files.length,
      paths: preview.files.map((file) => file.path),
      replaced: preview.replaced,
    };
  }
  async apply(
    root: string,
    planId: string,
    shouldUndo = false,
  ): Promise<ReplacementReceipt> {
    if (this.isApplying) this.reject("replacements.busy");
    const plan = this.plans.get(planId);
    if (!plan || plan.isApplied !== shouldUndo)
      this.reject("replacements.expired");
    this.isApplying = true;
    const stagedFiles: StagedReplacement[] = [];
    const writtenIndices: number[] = [];
    try {
      if (plan.preview.root !== (await realpath(root)))
        this.reject("replacements.expired");
      await this.stageAndWritePlan(
        planId,
        plan,
        shouldUndo,
        stagedFiles,
        writtenIndices,
      );
      plan.isApplied = !shouldUndo;
      if (shouldUndo) this.plans.delete(planId);
      return this.planReceipt(plan);
    } catch (error) {
      await rollbackReplacements(plan, stagedFiles, writtenIndices, shouldUndo);
      throw error;
    } finally {
      await Promise.allSettled(
        stagedFiles.flatMap(({ replacementPath, rollbackPath }) => [
          rm(replacementPath, { force: true }),
          rm(rollbackPath, { force: true }),
        ]),
      );
      this.isApplying = false;
    }
  }

  private async stageAndWritePlan(
    planId: string,
    plan: ReplacementPlan,
    shouldUndo: boolean,
    stagedFiles: StagedReplacement[],
    writtenIndices: number[],
  ) {
    for (const [index, file] of plan.preview.files.entries()) {
      const path = await this.resolveReplaceablePath(
        plan.preview.root,
        file.path,
      );
      if (path !== plan.absolutePaths[index])
        this.reject("replacements.unsafe");
      await this.requireExpectedContents(planId, path, file, { shouldUndo, format: plan.formats[index]! });
      stagedFiles.push(await stageReplacement(path, file, { shouldUndo, format: plan.formats[index]! }));
    }
    for (const [index, file] of plan.preview.files.entries()) {
      const path = await this.resolveReplaceablePath(
        plan.preview.root,
        file.path,
      );
      await this.requireExpectedContents(planId, path, file, { shouldUndo, format: plan.formats[index]! });
      await rename(stagedFiles[index]!.replacementPath, path);
      writtenIndices.push(index);
    }
  }

  private async requireExpectedContents(
    planId: string,
    path: string,
    file: PreviewedFile,
    { shouldUndo, format }: { shouldUndo: boolean; format: TextFormat },
  ) {
    if (await hasExpectedContents(path, shouldUndo ? file.after : file.before, format))
      return;
    if (shouldUndo) this.plans.delete(planId);
    this.reject(
      shouldUndo ? "replacements.undoChanged" : "replacements.changed",
      file.path,
    );
  }
}

async function stageReplacement(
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

async function rollbackReplacements(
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
