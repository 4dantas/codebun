import { lstat, realpath, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { decodeFileText, encodeFileText } from "../../../../src/adapters/workspace/text-format";
import type { TextFormat } from "../../../../src/domain/workspace-files";
import { isLocale } from "../../../../src/i18n";
import { textIn, type CoreKey } from "../../../../src/i18n/core";
import type {
  ReplacementPreview,
  ReplacementReceipt,
} from "../../contracts/replacements";
import { queryPattern, type TextOptions } from "./search";
import {
  hasExpectedContents,
  readBoundedFile,
  rollbackReplacements,
  stageReplacement,
  type PreviewedFile,
  type ReplacementPlan,
  type StagedReplacement,
} from "./replacement-files";
import { replaceMatches } from "./replacement-files";

const replacementLimits = {
  files: 100,
  bytes: 4_000_000,
  fileBytes: 1_000_000,
  plans: 4,
};

interface PreviewRequest {
  query: string;
  replacement: string;
  paths: string[];
  options?: TextOptions;
}

interface Matching {
  pattern: RegExp;
  replacement: string;
  options: TextOptions;
}

interface WriteProgress {
  shouldUndo: boolean;
  stagedFiles: StagedReplacement[];
  writtenIndices: number[];
}

function isSearchableQuery(query: unknown) {
  return typeof query === "string" && query.length >= 2 && query.length <= 200 && !/[\0\r\n]/.test(query);
}

function isPathList(paths: unknown) {
  return Array.isArray(paths) && !!paths.length && paths.every((name) => typeof name === "string");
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
  async preview(rootPath: string, request: PreviewRequest): Promise<ReplacementPreview> {
    if (this.isApplying) this.reject("replacements.busy");
    this.validatePreviewRequest(request);
    const root = await realpath(rootPath);
    const { query, replacement, paths, options = {} } = request;
    const plan: ReplacementPlan = {
      preview: {
        id: crypto.randomUUID(),
        root,
        query,
        replacement,
        files: [],
        replaced: 0,
      },
      absolutePaths: [],
      formats: [],
      isApplied: false,
    };
    const matching = { pattern: queryPattern(query, options, true), replacement, options };
    await this.addPreviewedFiles(plan, paths, matching);
    this.rememberPlan(plan);
    return structuredClone(plan.preview);
  }

  private async addPreviewedFiles(plan: ReplacementPlan, relativeNames: string[], matching: Matching) {
    const { root } = plan.preview;
    let previewBytes = 0;
    const seenPaths = new Set<string>();
    for (const relativeName of relativeNames) {
      const path = await this.resolveReplaceablePath(root, relativeName);
      if (seenPaths.has(path)) continue;
      seenPaths.add(path);
      const { format, ...file } = await this.previewFile(path, root, matching);
      previewBytes +=
        Buffer.byteLength(file.before) + Buffer.byteLength(file.after);
      if (previewBytes > replacementLimits.bytes)
        this.reject("replacements.large");
      if (!file.count || file.before === file.after) continue;
      plan.preview.files.push(file);
      plan.preview.replaced += file.count;
      plan.absolutePaths.push(path);
      plan.formats.push(format);
    }
  }

  private validatePreviewRequest({ query, replacement, paths }: PreviewRequest) {
    if (!isSearchableQuery(query) || typeof replacement !== "string" || !isPathList(paths))
      this.reject("replacements.invalid");
    if (
      paths.length > replacementLimits.files ||
      replacement.length > replacementLimits.fileBytes
    )
      this.reject("replacements.large");
  }

  private async previewFile(
    path: string,
    root: string,
    { pattern, replacement, options }: Matching,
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
      await this.stageAndWritePlan(planId, plan, { shouldUndo, stagedFiles, writtenIndices });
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
    { shouldUndo, stagedFiles, writtenIndices }: WriteProgress,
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
