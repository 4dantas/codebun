import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { t } from "../../i18n/core";
import { validateSkillPath, type SkillPackage } from "./skill-package";
import { normalizeSkillName, parseFrontmatter } from "./skills";
import type { SkillPreview } from "../../domain/skill-catalog";

export type SkillFiles = SkillPackage["files"];

const maxFiles = 1024;
const maxPackageBytes = 32 * 1024 * 1024;
const maxMarkdownBytes = 512 * 1024;
const executableBits = 0o111;
const privateMode = 0o600;
const executableMode = 0o700;

interface PackageReading {
  directory: string;
  importing: boolean;
  files: SkillFiles;
  totalBytes: number;
  entries: number;
}

async function readPackageFile(reading: PackageReading, path: string) {
  const absolute = join(reading.directory, path);
  const metadata = await lstat(absolute);
  reading.totalBytes += metadata.size;
  if (!metadata.isFile() || reading.totalBytes > maxPackageBytes) throw new Error(t("registry.invalidPackage"));
  reading.files.push({ path, content: await readFile(absolute), executable: !!(metadata.mode & executableBits) });
}

async function collectPackageFiles(reading: PackageReading, folder: string) {
  for (const entry of await readdir(join(reading.directory, folder), { withFileTypes: true })) {
    if (++reading.entries > maxFiles) throw new Error(t("registry.invalidPackage"));
    if (reading.importing && entry.name === ".git" && entry.isDirectory()) continue;
    const path = folder ? folder + "/" + entry.name : entry.name;
    validateSkillPath(path);
    if (entry.isDirectory()) await collectPackageFiles(reading, path);
    else await readPackageFile(reading, path);
  }
}

export async function readDirectory(directory: string, importing = false): Promise<SkillFiles> {
  if (!(await lstat(directory)).isDirectory()) throw new Error(t("registry.invalidPackage"));
  const reading: PackageReading = { directory, importing, files: [], totalBytes: 0, entries: 0 };
  await collectPackageFiles(reading, "");
  return reading.files;
}

export function packageHash(files: SkillFiles) {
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

export function describePackage(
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

export async function stagePackage(directory: string, files: SkillFiles) {
  await mkdir(directory);
  for (const file of files) {
    const target = join(directory, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content, { flag: "wx", mode: file.executable ? executableMode : privateMode });
  }
}
