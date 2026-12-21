import type { SkillPreviewInput, SkillPreview } from "../../domain/skill-catalog";
export type { SkillPreviewInput, SkillPreview } from "../../domain/skill-catalog";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ManagedSkill } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";
import { registryRoot, skillRegistryFile, skillsDir, withRegistryFile, writeJson } from "./registry-files";
import { validateSkillPath, fetchSkillPackage, type SkillPackage } from "./skill-package";
import { listManagedSkills, normalizeSkillName, parseFrontmatter, readManagedSkillRegistry } from "./skills";

type SkillFiles = SkillPackage["files"];
interface ReviewedPackage {
  preview: SkillPreview;
  files: SkillFiles;
  hash: string;
  replacedHash?: string;
}

const maxFiles = 1024;
const maxPackageBytes = 32 * 1024 * 1024;
const maxMarkdownBytes = 512 * 1024;
const maxRetainedPackages = 3;
const executableBits = 0o111;
const privateMode = 0o600;
const executableMode = 0o700;

async function readDirectory(directory: string, importing = false): Promise<SkillFiles> {
  if (!(await lstat(directory)).isDirectory()) throw new Error(t("registry.invalidPackage"));
  const files: SkillFiles = [];
  let totalBytes = 0;
  let entries = 0;
  async function collect(folder: string) {
    for (const entry of await readdir(join(directory, folder), { withFileTypes: true })) {
      if (++entries > maxFiles) throw new Error(t("registry.invalidPackage"));
      if (importing && entry.name === ".git" && entry.isDirectory()) continue;
      const path = folder ? folder + "/" + entry.name : entry.name;
      validateSkillPath(path);
      if (entry.isDirectory()) {
        await collect(path);
        continue;
      }
      const absolute = join(directory, path);
      const metadata = await lstat(absolute);
      totalBytes += metadata.size;
      if (!metadata.isFile() || totalBytes > maxPackageBytes) throw new Error(t("registry.invalidPackage"));
      files.push({ path, content: await readFile(absolute), executable: !!(metadata.mode & executableBits) });
    }
  }
  await collect("");
  return files;
}

function packageHash(files: SkillFiles) {
  const digest = createHash("sha256");
  let totalBytes = 0;
  if (files.length > maxFiles) throw new Error(t("registry.invalidPackage"));
  for (const file of files.slice().sort((left, right) => (left.path < right.path ? -1 : 1))) {
    validateSkillPath(file.path);
    totalBytes += file.content.byteLength;
    if (totalBytes > maxPackageBytes) throw new Error(t("registry.invalidPackage"));
    digest.update(
      JSON.stringify([file.path, file.content.byteLength, process.platform !== "win32" && !!file.executable]),
    );
    digest.update(file.content);
  }
  return digest.digest("hex");
}

function describePackage(
  files: SkillFiles,
  source: string,
  fallbackName: string,
  directory?: string,
): SkillPreview {
  const document = files.find((file) => file.path === "SKILL.md");
  if (!document || document.content.byteLength > maxMarkdownBytes) throw new Error(t("registry.invalidPackage"));
  const markdown = new TextDecoder("utf-8", { fatal: true }).decode(document.content);
  if (!markdown.trim()) throw new Error(t("registry.skillContentRequired"));
  const { name, description } = parseFrontmatter(markdown);
  const normalized = normalizeSkillName(fallbackName || name || (directory && basename(directory)) || "");
  validateSkillPath(normalized);
  return {
    name: normalized,
    description,
    source,
    markdown,
    files: files.map((file) => file.path).sort(),
    status: "installed",
  };
}

async function stagePackage(directory: string, files: SkillFiles) {
  await mkdir(directory);
  for (const file of files) {
    const target = join(directory, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content, { flag: "wx", mode: file.executable ? executableMode : privateMode });
  }
}

async function checkDestination(review: ReviewedPackage, previous?: ManagedSkill) {
  const destination = join(skillsDir(), review.preview.name);
  const metadata = await lstat(destination).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!metadata && !previous && !review.replacedHash) return;
  if (
    metadata?.isDirectory() &&
    previous &&
    review.replacedHash &&
    previous.source === review.preview.source &&
    previous.packageHash === review.replacedHash &&
    packageHash(await readDirectory(destination)) === review.replacedHash
  )
    return;
  throw new Error(t("registry.skillConflict"));
}

async function commitPackage(review: ReviewedPackage, staging: string) {
  const { name, description, source } = review.preview;
  const skills = await readManagedSkillRegistry();
  const previous = skills.find((skill) => skill.name === name);
  await checkDestination(review, previous);
  const destination = join(skillsDir(), name);
  const backup = join(staging, "previous");
  const installed: ManagedSkill = {
    ...previous,
    name,
    description,
    source,
    path: join(destination, "SKILL.md"),
    installedAt: new Date().toISOString(),
    enabled: previous?.enabled ?? true,
    packageHash: review.hash,
  };
  if (previous) await rename(destination, backup);
  try {
    await rename(join(staging, "package"), destination);
    try {
      await writeJson(skillRegistryFile(), [...skills.filter((skill) => skill.name !== name), installed]);
    } catch (error) {
      await rename(destination, join(staging, "package"));
      throw error;
    }
  } catch (error) {
    if (previous) await rename(backup, destination);
    throw error;
  }
  if (previous) await rm(backup, { recursive: true });
  return installed;
}

export class SkillLibrary {
  private readonly previews = new Map<string, ReviewedPackage>();

  constructor(private readonly download = fetchSkillPackage) {}

  async preview(input: SkillPreviewInput): Promise<SkillPreview> {
    const installed = await listManagedSkills();
    if ("name" in input) {
      const skill = installed.find((entry) => entry.name === input.name);
      if (!skill) throw new Error(t("registry.skillNotFound", { name: input.name }));
      return describePackage(await readDirectory(dirname(skill.path)), skill.source, skill.name);
    }
    const files =
      "directory" in input
        ? await readDirectory(resolve(input.directory), true)
        : (await this.download(input)).files;
    const source =
      "directory" in input ? resolve(input.directory) : "https://skills.sh/" + input.source + "/" + input.skillId;
    const preview = describePackage(
      files,
      source,
      "directory" in input ? "" : input.skillId,
      "directory" in input ? input.directory : undefined,
    );
    const hash = packageHash(files);
    const previous = installed.find((entry) => entry.name === preview.name);
    if (previous && (previous.source !== source || !previous.packageHash))
      return { ...preview, status: "conflict" };
    if (previous?.packageHash === hash) return { ...preview, status: "current" };
    const token = randomUUID();
    if (this.previews.size >= maxRetainedPackages) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(token, { preview, files, hash, replacedHash: previous?.packageHash });
    return { ...preview, token, status: previous ? "update" : "install" };
  }

  async install(token: string): Promise<ManagedSkill> {
    const review = this.previews.get(token);
    if (!review) throw new Error(t("registry.previewExpired"));
    await mkdir(skillsDir(), { recursive: true });
    const staging = await mkdtemp(join(registryRoot(), ".skill-"));
    try {
      await stagePackage(join(staging, "package"), review.files);
      const installed = await withRegistryFile(skillRegistryFile(), () => commitPackage(review, staging));
      this.previews.delete(token);
      return installed;
    } finally {
      await rm(join(staging, "package"), { recursive: true, force: true });
      if (!(await readdir(staging)).length) await rm(staging, { recursive: true });
    }
  }
}
