import type { ManagedSkill } from "../../domain/mcp-registry";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { t } from "../../i18n/core";
import {
  readJsonArray,
  skillRegistryFile,
  skillsDir,
  withRegistryFile,
  writeJson,
} from "./registry-files";
import { isEnabledInProject, setProjectVisibility } from "./project-visibility";
import { DEFAULT_FILE_MODE, writeAtomic } from "./write-atomic";

export function parseFrontmatter(markdown: string): {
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
    if (/^[>|][-+]?$/.test(unquoted)) continue;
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

export function listManagedSkills(): Promise<ManagedSkill[]> {
  return withRegistryFile(skillRegistryFile(), readManagedSkillRegistry);
}

async function readManagedSkillRegistry(): Promise<ManagedSkill[]> {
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
  return withRegistryFile(skillRegistryFile(), () => saveManagedSkill({ name, markdown, source, description }));
}

async function saveManagedSkill(
  { name, markdown, source, description }: { name: string; markdown: string; source: string; description?: string },
): Promise<ManagedSkill> {
  const targetDir = join(skillsDir(), name);
  const targetFile = join(targetDir, "SKILL.md");
  await mkdir(targetDir, { recursive: true });
  await writeAtomic(
    targetFile,
    markdown.endsWith("\n") ? markdown : markdown + "\n",
    DEFAULT_FILE_MODE,
  );

  const skills = await readManagedSkillRegistry();
  const previous = skills.find((skill) => skill.name === name);
  const record: ManagedSkill = {
    name,
    ...(previous?.disabledProjects ? { disabledProjects: previous.disabledProjects } : {}),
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
  projectPath?: string,
): Promise<ManagedSkill> {
  return withRegistryFile(skillRegistryFile(), async () => {
    const skills = await readManagedSkillRegistry();
    const index = skills.findIndex((skill) => skill.name === name);
    if (index < 0) throw new Error(t("registry.skillNotFound", { name }));
    const skill = skills[index]!;
    const updated = { ...skill, ...setProjectVisibility(skill, enabled, projectPath) };
    skills[index] = updated;
    await writeJson(skillRegistryFile(), skills);
    return updated;
  });
}

export async function removeManagedSkill(name: string): Promise<void> {
  return withRegistryFile(skillRegistryFile(), async () => {
    const skills = await readManagedSkillRegistry();
    const next = skills.filter((skill) => skill.name !== name);
    await writeJson(skillRegistryFile(), next);
    await rm(join(skillsDir(), name), { recursive: true, force: true }).catch(
      () => {},
    );
  });
}

export async function activeManagedSkills(projectPath?: string): Promise<ManagedSkill[]> {
  return (await listManagedSkills()).filter((skill) => isEnabledInProject(skill, projectPath));
}

export async function readManagedSkill(
  name: string,
  projectPath?: string,
): Promise<{ skill: ManagedSkill; content: string }> {
  const skills = projectPath ? await activeManagedSkills(projectPath) : await listManagedSkills();
  const skill = skills.find((skill) => skill.name === name);
  if (!skill) throw new Error(t("registry.skillNotFound", { name }));
  const content = await readFile(skill.path, "utf8");
  return { skill, content };
}
