import type { ManagedSkill } from "../../domain/mcp-registry";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { t } from "../../i18n/core";
import {
  readJsonArray,
  skillRegistryFile,
  skillsDir,
  withRegistryFile,
  writeJson,
} from "./registry-files";
import { isEnabledInProject, setProjectVisibility } from "./project-visibility";

export function skillFrontmatter(markdown: string) {
  if (!/^---\r?\n/.test(markdown)) return undefined;
  return /^---\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(markdown)?.[1];
}

interface SkillMetadata {
  name?: string;
  description?: string;
}

export function parseFrontmatter(markdown: string): SkillMetadata {
  const frontmatter = skillFrontmatter(markdown);
  if (!frontmatter) return {};
  return readYamlMetadata(frontmatter) ?? readMetadataLines(frontmatter);
}

function readYamlMetadata(frontmatter: string): SkillMetadata | undefined {
  try {
    const document = Bun.YAML.parse(frontmatter);
    if (!document || typeof document !== "object" || Array.isArray(document)) return undefined;
    const fields = new Map(Object.entries(document).map(([key, field]) => [key.toLowerCase(), field]));
    const readText = (key: keyof SkillMetadata) => {
      const field: unknown = fields.get(key);
      const text = typeof field === "string" || typeof field === "number" ? String(field).trim() : "";
      return text ? { [key]: text } : {};
    };
    return { ...readText("name"), ...readText("description") };
  } catch {
    return undefined;
  }
}

function readMetadataLines(frontmatter: string): SkillMetadata {
  const meta: SkillMetadata = {};
  for (const line of frontmatter.split(/\r?\n/)) {
    const keyValueMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line);
    if (!keyValueMatch) continue;
    const key = keyValueMatch[1]!.toLowerCase();
    const unquoted = keyValueMatch[2]!.trim().replace(/^["']|["']$/g, "");
    if (/^[>|][-+]?$/.test(unquoted)) continue;
    if (key === "name") meta.name = unquoted;
    else if (key === "description") meta.description = unquoted;
  }
  return meta;
}

export function normalizeSkillName(name: string): string {
  const clean = name
    .trim()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean || clean === "." || clean === "..") throw new Error(t("registry.skillNameInvalid"));
  return clean;
}

export function listManagedSkills(): Promise<ManagedSkill[]> {
  return withRegistryFile(skillRegistryFile(), readManagedSkillRegistry);
}

async function describeSilentSkills(indexedSkills: ManagedSkill[]) {
  const described: ManagedSkill[] = [];
  for (const skill of indexedSkills) {
    if (skill.description) continue;
    const { description } = parseFrontmatter(await readFile(skill.path, "utf8").catch(() => ""));
    if (description) described.push({ ...skill, description });
  }
  return described;
}

async function readLocalSkill(name: string): Promise<ManagedSkill | undefined> {
  const skillMd = join(skillsDir(), name, "SKILL.md");
  const fileStat = await stat(skillMd).catch(() => null);
  if (!fileStat?.isFile()) return;
  const markdown = await readFile(skillMd, "utf8").catch(() => "");
  const { description } = parseFrontmatter(markdown);
  return {
    name,
    ...(description ? { description } : {}),
    enabled: true,
    source: "local",
    path: skillMd,
    installedAt: new Date().toISOString(),
  };
}

async function discoverLocalSkills(known: Map<string, ManagedSkill>) {
  const directories = await readdir(skillsDir(), { withFileTypes: true }).catch(
    () => [],
  );
  const discovered: ManagedSkill[] = [];
  for (const entry of directories) {
    if (!entry.isDirectory() || known.has(entry.name)) continue;
    const skill = await readLocalSkill(entry.name);
    if (skill) discovered.push(skill);
  }
  return discovered;
}

export async function readManagedSkillRegistry(): Promise<ManagedSkill[]> {
  const indexedSkills = await readJsonArray<ManagedSkill>(skillRegistryFile());
  const known = new Map(indexedSkills.map((skill) => [skill.name, skill]));
  const changed = [
    ...(await describeSilentSkills(indexedSkills)),
    ...(await discoverLocalSkills(known)),
  ];
  for (const skill of changed) known.set(skill.name, skill);
  const merged = [...known.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  if (changed.length) await writeJson(skillRegistryFile(), merged);
  return merged;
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
    if (!skills.some((skill) => skill.name === name) || !name || /[\\/]/.test(name) || /^\.+$/.test(name))
      throw new Error(t("registry.skillNotFound", { name }));
    await rm(join(skillsDir(), name), { recursive: true, force: true });
    await writeJson(skillRegistryFile(), skills.filter((skill) => skill.name !== name));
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
