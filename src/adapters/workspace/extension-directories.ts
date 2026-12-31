import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { t } from "../../i18n/core";
import { parseFrontmatter } from "../mcp/skills";
import type { Extension } from "./extensions";

export type ExtensionSource = Pick<Extension, "path" | "origin">;

const extensionSubdirectories = [
  ["skills", "skill"],
  ["agents", "agent"],
  ["plugins", "plugin"],
] as const;

type DirectoryKind = (typeof extensionSubdirectories)[number][1];

const isReservedName = (name: string) =>
  name.startsWith(".") || ["cache", "marketplaces", "repos"].includes(name);

async function isDirectoryCandidate(candidate: Dirent, path: string) {
  if (candidate.isDirectory()) return true;
  return candidate.isSymbolicLink() && !!(await stat(path).catch(() => null))?.isDirectory();
}

async function isExtensionCandidate(candidate: Dirent, path: string, kind: DirectoryKind) {
  if (kind === "skill" && !(await stat(join(path, "SKILL.md")).catch(() => null))) return false;
  return (await isDirectoryCandidate(candidate, path)) || candidate.name.endsWith(".md");
}

async function readSkillDescription(skillDirectory: string) {
  const markdown = await readFile(join(skillDirectory, "SKILL.md"), "utf8").catch(() => "");
  return parseFrontmatter(markdown).description;
}

export async function scanExtensionDirectories(
  result: Extension[],
  source: ExtensionSource,
) {
  for (const [subdirectory, kind] of extensionSubdirectories) {
    const extensionDirectory = join(source.path, subdirectory);
    for (const candidate of await readdir(extensionDirectory, {
      withFileTypes: true,
    }).catch(() => [])) {
      if (isReservedName(candidate.name)) continue;
      const path = join(extensionDirectory, candidate.name);
      if (!(await isExtensionCandidate(candidate, path, kind))) continue;
      result.push({
        kind,
        name: candidate.name.replace(/\.md$/, ""),
        path,
        origin: source.origin,
        status: t("ext.discovered"),
        ...(kind === "skill" && {
          description: await readSkillDescription(path),
        }),
      });
    }
  }
}
