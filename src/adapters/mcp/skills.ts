import type { ManagedSkill } from "../../domain/mcp-registry";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { t } from "../../i18n/core";
import {
  readJsonArray,
  skillRegistryFile,
  skillsDir,
  writeJson,
} from "./registry-files";
import { writeAtomic } from "./write-atomic";

function parseFrontmatter(markdown: string): {
  name?: string;
  description?: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return {};
  const meta: { name?: string; description?: string } = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const keyValueMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!keyValueMatch) continue;
    const key = keyValueMatch[1]!.toLowerCase();
    const unquoted = keyValueMatch[2]!.trim().replace(/^["']|["']$/g, "");
    if (key === "name") meta.name = unquoted;
    else if (key === "description") meta.description = unquoted;
  }
  return meta;
}

function normalizeSkillName(name: string): string {
  const clean = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean) throw new Error(t("registry.skillNameInvalid"));
  return clean;
}

export async function listManagedSkills(): Promise<ManagedSkill[]> {
  const indexedSkills = await readJsonArray<ManagedSkill>(skillRegistryFile());
  const known = new Map(indexedSkills.map((skill) => [skill.name, skill]));
  const directories = await readdir(skillsDir(), { withFileTypes: true }).catch(
    () => [],
  );
  let hasNewSkills = false;
  for (const entry of directories) {
    if (!entry.isDirectory() || known.has(entry.name)) continue;
    const skillMd = join(skillsDir(), entry.name, "SKILL.md");
    const fileStat = await stat(skillMd).catch(() => null);
    if (!fileStat?.isFile()) continue;
    const markdown = await readFile(skillMd, "utf8").catch(() => "");
    const frontmatter = parseFrontmatter(markdown);
    const added: ManagedSkill = {
      name: entry.name,
      ...(frontmatter.description
        ? { description: frontmatter.description }
        : {}),
      enabled: true,
      source: "local",
      path: skillMd,
      installedAt: new Date().toISOString(),
    };
    known.set(added.name, added);
    hasNewSkills = true;
  }
  const merged = [...known.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  if (hasNewSkills) await writeJson(skillRegistryFile(), merged);
  return merged;
}

async function readSkillSource(sourcePath: string) {
  const candidate = resolve(sourcePath);
  const candidateStat = await stat(candidate).catch(() => null);
  if (!candidateStat)
    throw new Error(t("registry.skillSourceMissing", { path: candidate }));
  const file = candidateStat.isDirectory()
    ? join(candidate, "SKILL.md")
    : candidate;
  const fileStat = await stat(file).catch(() => null);
  if (!fileStat?.isFile())
    throw new Error(t("registry.skillSourceMissing", { path: file }));
  return {
    markdown: await readFile(file, "utf8"),
    source: candidate,
    directoryName: candidateStat.isDirectory()
      ? basename(candidate)
      : basename(dirname(file)),
  };
}

export async function installManagedSkill(input: {
  name?: string;
  sourcePath?: string;
  content?: string;
  description?: string;
}): Promise<ManagedSkill> {
  const sourcePath = input.sourcePath?.trim();
  const { markdown, source, directoryName } = sourcePath
    ? await readSkillSource(sourcePath)
    : {
        markdown: input.content?.trim() ?? "",
        source: "inline",
        directoryName: "",
      };

  if (!markdown.trim()) throw new Error(t("registry.skillContentRequired"));
  const frontmatter = parseFrontmatter(markdown);
  const name = normalizeSkillName(
    input.name?.trim() || frontmatter.name || directoryName,
  );
  const description =
    input.description?.trim() || frontmatter.description || undefined;
  const targetDir = join(skillsDir(), name);
  const targetFile = join(targetDir, "SKILL.md");
  await mkdir(targetDir, { recursive: true });
  await writeAtomic(
    targetFile,
    markdown.endsWith("\n") ? markdown : markdown + "\n",
  );

  const skills = await listManagedSkills();
  const record: ManagedSkill = {
    name,
    ...(description ? { description } : {}),
    enabled: true,
    source,
    path: targetFile,
    installedAt: new Date().toISOString(),
  };
  const next = skills.filter((skill) => skill.name !== name);
  next.push(record);
  await writeJson(skillRegistryFile(), next);
  return record;
}

export async function toggleManagedSkill(
  name: string,
  enabled: boolean,
): Promise<ManagedSkill> {
  const skills = await listManagedSkills();
  const index = skills.findIndex((skill) => skill.name === name);
  if (index < 0) throw new Error(t("registry.skillNotFound", { name }));
  const updated: ManagedSkill = { ...skills[index]!, enabled };
  skills[index] = updated;
  await writeJson(skillRegistryFile(), skills);
  return updated;
}

export async function removeManagedSkill(name: string): Promise<void> {
  const skills = await listManagedSkills();
  const next = skills.filter((skill) => skill.name !== name);
  await writeJson(skillRegistryFile(), next);
  await rm(join(skillsDir(), name), { recursive: true, force: true }).catch(
    () => {},
  );
}

export async function activeManagedSkills(): Promise<ManagedSkill[]> {
  return (await listManagedSkills()).filter((skill) => skill.enabled);
}

export async function readManagedSkill(
  name: string,
): Promise<{ skill: ManagedSkill; content: string }> {
  const skills = await listManagedSkills();
  const skill =
    skills.find((skill) => skill.name === name && skill.enabled) ??
    skills.find((skill) => skill.name === name);
  if (!skill) throw new Error(t("registry.skillNotFound", { name }));
  const content = await readFile(skill.path, "utf8");
  return { skill, content };
}
