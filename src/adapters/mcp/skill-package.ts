import type { RepositorySkill } from "../../domain/extension-metadata";
import { githubApiOrigin, githubSource, downloadBytes } from "../github/download";
import type { SkillPackageRef } from "../../domain/skill-catalog";
export type { SkillPackageRef } from "../../domain/skill-catalog";
import { createHash } from "node:crypto";
import { parseFrontmatter, skillFrontmatter } from "./skills";

export interface SkillPackage {
  files: { path: string; content: Uint8Array; executable?: boolean }[];
  revision: string;
}

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size?: number;
}

interface Repository {
  name: string;
  owner: string;
  commit: string;
  signal: AbortSignal;
}

const RAW_ORIGIN = "https://raw.githubusercontent.com";
const GIT_SHA = /^[0-9a-f]{40}$/;
const SKILL_FILE = "SKILL.md";
const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/";
const REGULAR_MODE = "100644";
const EXECUTABLE_MODE = "100755";
const TOTAL_TIMEOUT_MS = 90_000;
const PARALLEL_DOWNLOADS = 8;
const MAX_SCANNED_SKILL_FILES = 300;
const MAX_PACKAGE_FILES = 500;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 10 * 1024 * 1024;
const MAX_TREE_BYTES = 16 * 1024 * 1024;

interface ManifestLimits {
  maxManifests: number;
  maxManifestBytes: number;
  maxTotalBytes: number;
}

const INSTALL_MANIFEST_LIMITS: ManifestLimits = {
  maxManifests: MAX_SCANNED_SKILL_FILES,
  maxManifestBytes: MAX_PACKAGE_BYTES,
  maxTotalBytes: MAX_PACKAGE_BYTES,
};
const DISCOVERY_MANIFEST_LIMITS: ManifestLimits = {
  maxManifests: 100,
  maxManifestBytes: 128 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
};
const DISCOVERY_TIMEOUT_MS = 30_000;
const MAX_DISCOVERY_TREE_BYTES = 4 * 1024 * 1024;

async function openRepository(source: string, timeoutMs = TOTAL_TIMEOUT_MS): Promise<Repository> {
  const [, owner, name] = githubSource.exec(source) ?? [];
  if (!owner || !name || name === "." || name === "..")
    throw new Error(`Unsupported skill source, expected a GitHub owner/repository: ${source}`);
  const signal = AbortSignal.timeout(timeoutMs);
  const commitBytes = await downloadBytes(
    `${githubApiOrigin}/repos/${owner}/${name}/commits/HEAD`,
    100,
    signal,
    "application/vnd.github.sha",
  );
  const commit = new TextDecoder().decode(commitBytes).trim();
  if (!GIT_SHA.test(commit)) throw new Error(`GitHub returned no commit for ${source}`);
  return { owner, name, commit, signal };
}

async function readRepositoryTree({ owner, name, commit, signal }: Repository, maxBytes = MAX_TREE_BYTES) {
  const treeBytes = await downloadBytes(
    `${githubApiOrigin}/repos/${owner}/${name}/git/trees/${commit}?recursive=1`,
    maxBytes,
    signal,
    "application/vnd.github+json",
  );
  const tree = JSON.parse(new TextDecoder().decode(treeBytes)) as {
    sha: string;
    truncated: boolean;
    tree: TreeEntry[];
  };
  if (tree.truncated) throw new Error(`Repository is too large to list completely: ${owner}/${name}`);
  return { rootSha: tree.sha, entries: tree.tree };
}

export function validateSkillPath(path: string) {
  if (
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          /[. ]$|[\\:\x00-\x1f]/.test(part) ||
          /^\.git$/i.test(part) ||
          /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part),
      )
  )
    throw new Error("Unsafe file path in skill: " + path);
}

async function downloadBlob(repository: Repository, entry: TreeEntry) {
  validateSkillPath(entry.path);
  if (entry.mode !== REGULAR_MODE && entry.mode !== EXECUTABLE_MODE)
    throw new Error(`Skill contains a symlink or submodule: ${entry.path}`);
  if (entry.size === undefined || entry.size > MAX_FILE_BYTES)
    throw new Error(`Skill file is too large: ${entry.path}`);
  const encodedPath = entry.path.split("/").map(encodeURIComponent).join("/");
  const content = await downloadBytes(
    `${RAW_ORIGIN}/${repository.owner}/${repository.name}/${repository.commit}/${encodedPath}`,
    entry.size,
    repository.signal,
  );
  const blobSha = createHash("sha1").update(`blob ${content.byteLength}\0`).update(content).digest("hex");
  if (blobSha !== entry.sha) throw new Error(`Skill file does not match the repository: ${entry.path}`);
  if (new TextDecoder().decode(content.subarray(0, LFS_POINTER_PREFIX.length)) === LFS_POINTER_PREFIX)
    throw new Error(`Skill file is stored in Git LFS: ${entry.path}`);
  return content;
}

async function mapInBatches<Input, Output>(inputs: Input[], transform: (input: Input) => Promise<Output>) {
  const outputs: Output[] = [];
  for (let start = 0; start < inputs.length; start += PARALLEL_DOWNLOADS)
    outputs.push(...(await Promise.all(inputs.slice(start, start + PARALLEL_DOWNLOADS).map(transform))));
  return outputs;
}

function toSlug(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function folderOf(skillFilePath: string) {
  return skillFilePath.slice(0, -SKILL_FILE.length);
}

function filesInFolder(entries: TreeEntry[], folder: string) {
  return entries
    .filter((entry) => entry.type !== "tree" && entry.path.startsWith(folder))
    .map((entry) => ({ ...entry, relativePath: entry.path.slice(folder.length) }));
}

async function readSkillManifests(repository: Repository, entries: TreeEntry[], limits: ManifestLimits) {
  const skillFiles = entries.filter(
    (entry) =>
      entry.type === "blob" &&
      [REGULAR_MODE, EXECUTABLE_MODE].includes(entry.mode) &&
      (entry.path === SKILL_FILE || entry.path.endsWith(`/${SKILL_FILE}`)),
  );
  const sizes = skillFiles.map((file) => file.size ?? Infinity);
  const totalBytes = sizes.reduce((total, size) => total + size, 0);
  if (
    skillFiles.length > limits.maxManifests ||
    totalBytes > limits.maxTotalBytes ||
    sizes.some((size) => size > limits.maxManifestBytes)
  )
    throw new Error("Repository has too many or oversized skill manifests");
  return mapInBatches(skillFiles, async (entry) => {
    const content = await downloadBlob(repository, entry);
    const markdown = new TextDecoder().decode(content);
    const declaredName = parseFrontmatter(markdown).name;
    const folder = folderOf(entry.path);
    const slug = declaredName ? toSlug(declaredName) : toSlug(folder.split("/").at(-2) ?? repository.name);
    return { slug, folder, path: entry.path, content, markdown };
  });
}

function countDistinctPackages(entries: TreeEntry[], folders: string[]) {
  return new Set(
    folders.map((folder) =>
      JSON.stringify(filesInFolder(entries, folder).map((file) => [file.relativePath, file.mode, file.sha])),
    ),
  ).size;
}

async function findSkillFolder(repository: Repository, entries: TreeEntry[], skillId: string) {
  const slug = toSlug(skillId);
  const manifests = await readSkillManifests(repository, entries, INSTALL_MANIFEST_LIMITS);
  const matches = manifests.filter((manifest) => manifest.slug === slug);
  if (matches.length === 0) throw new Error(`Skill not found in the repository: ${skillId}`);
  if (countDistinctPackages(entries, matches.map((match) => match.folder)) > 1)
    throw new Error(`Ambiguous skill: ${skillId}`);
  return matches[0]!;
}

function parseYamlDescription(markdown: string) {
  const frontmatter = skillFrontmatter(markdown);
  if (frontmatter === undefined) return undefined;
  try {
    const description = (Bun.YAML.parse(frontmatter) as { description?: unknown } | null)?.description;
    return typeof description === "string" ? description : undefined;
  } catch {
    return parseFrontmatter(markdown).description;
  }
}

export async function fetchSkillDescriptions(source: string): Promise<RepositorySkill[]> {
  const repository = await openRepository(source, DISCOVERY_TIMEOUT_MS);
  const { entries } = await readRepositoryTree(repository, MAX_DISCOVERY_TREE_BYTES);
  const manifests = await readSkillManifests(repository, entries, DISCOVERY_MANIFEST_LIMITS);
  const manifestsBySkillId = new Map<string, typeof manifests>();
  for (const manifest of manifests) {
    const matches = manifestsBySkillId.get(manifest.slug) ?? [];
    matches.push(manifest);
    manifestsBySkillId.set(manifest.slug, matches);
  }
  return [...manifestsBySkillId].flatMap(([skillId, matches]) => {
    if (!skillId || countDistinctPackages(entries, matches.map((match) => match.folder)) > 1) return [];
    const description = parseYamlDescription(matches[0]!.markdown)?.trim();
    return description ? [{ skillId, description, path: matches[0]!.path }] : [];
  });
}

export async function fetchSkillPackage(input: SkillPackageRef): Promise<SkillPackage> {
  const repository = await openRepository(input.source);
  const { rootSha, entries } = await readRepositoryTree(repository);
  const { folder, content } = await findSkillFolder(repository, entries, input.skillId);
  const skillFiles = filesInFolder(entries, folder);
  const packageBytes = skillFiles.reduce((total, file) => total + (file.size ?? 0), 0);
  if (skillFiles.length > MAX_PACKAGE_FILES || packageBytes > MAX_PACKAGE_BYTES)
    throw new Error(`Skill package is too large: ${input.skillId}`);
  const paths = new Map<string, string>();
  for (const file of skillFiles) {
    const parts = file.relativePath.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const path = parts.slice(0, depth).join("/");
      const key = path.toLowerCase();
      const identity = depth === parts.length ? path : path + "/";
      if (paths.has(key) && paths.get(key) !== identity)
        throw new Error("Skill has file or directory names that differ only by case");
      paths.set(key, identity);
    }
  }
  const files = await mapInBatches(skillFiles, async (file) => ({
    path: file.relativePath,
    content: file.relativePath === SKILL_FILE ? content : await downloadBlob(repository, file),
    ...(file.mode === EXECUTABLE_MODE ? { executable: true } : {}),
  }));
  const folderEntry = entries.find((entry) => entry.type === "tree" && `${entry.path}/` === folder);
  return { files, revision: folderEntry?.sha ?? rootSha };
}
