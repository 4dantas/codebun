import type { SkillPreviewInput, SkillPreview } from "../../domain/skill-catalog";
export type { SkillPreviewInput, SkillPreview } from "../../domain/skill-catalog";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ManagedSkill } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";
import { registryRoot, skillRegistryFile, skillsDir, withRegistryFile, writeJson } from "./registry-files";
import { fetchSkillPackage } from "./skill-package";
import { listManagedSkills, readManagedSkillRegistry } from "./skills";
import {
  describePackage,
  packageHash,
  readDirectory,
  stagePackage,
  type SkillFiles,
} from "./skill-package-files";

interface ReviewedPackage {
  preview: SkillPreview;
  files: SkillFiles;
  hash: string;
  replacedHash?: string;
}

const maxRetainedPackages = 3;

function isInstallReviewed(review: ReviewedPackage, previous?: ManagedSkill) {
  if (!previous || !review.replacedHash) return false;
  return previous.source === review.preview.source && previous.packageHash === review.replacedHash;
}

async function checkDestination(review: ReviewedPackage, previous?: ManagedSkill) {
  const destination = join(skillsDir(), review.preview.name);
  const metadata = await lstat(destination).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!metadata && !previous && !review.replacedHash) return;
  const isReviewedInstall = metadata?.isDirectory() && isInstallReviewed(review, previous);
  if (isReviewedInstall && packageHash(await readDirectory(destination)) === review.replacedHash) return;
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
