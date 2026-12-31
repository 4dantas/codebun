import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import * as toml from "@iarna/toml";
import type { EngineId } from "../../domain/types";
import { agentManifests, agentManifest } from "../engines/manifest";

function ancestorDirectories(origin: string) {
  const ancestors: string[] = [];
  for (let path = origin; ; path = dirname(path)) {
    ancestors.unshift(path);
    if (path === dirname(path)) return ancestors;
  }
}

async function listRuleFiles(directory: string, rulesDirectory: string | undefined) {
  if (!rulesDirectory) return [];
  return (await readdir(join(directory, rulesDirectory)).catch(() => []))
    .filter((file) => /\.mdc?$/.test(file))
    .sort()
    .map((file) => join(rulesDirectory, file));
}

export async function inheritedInstructions(
  engine: EngineId,
  origin: string,
  execution: string,
): Promise<string> {
  if (origin === execution) return "";
  const { inheritedInstructionFiles, rulesDirectory } = agentManifest(engine);
  const blocks: string[] = [];
  for (const directory of ancestorDirectories(origin)) {
    const rules = await listRuleFiles(directory, rulesDirectory);
    for (const name of [...inheritedInstructionFiles, ...rules]) {
      const source = join(directory, name);
      const text = await readFile(source, "utf8").catch(() => null);
      if (!text) continue;
      const mapped = resolve(execution, relative(origin, source));
      const copy = await readFile(mapped, "utf8").catch(() => null);
      if (copy === text) continue;
      blocks.push(
        `Native project instructions from ${source}. Their original scope maps to the execution worktree ${execution}; sibling workspace roots keep their own rules. Resolve file references against the original instruction file.\n${text}`,
      );
    }
  }
  return blocks.join("\n\n");
}

export async function codexOriginOverrides(
  origin: string,
  execution: string,
): Promise<Record<string, unknown>> {
  if (origin === execution) return {};
  const source = await readFile(
    join(origin, agentManifests.codex.configDirectory, "config.toml"),
    "utf8",
  ).catch(() => null);
  if (!source) return {};
  const nativeConfig = toml.parse(source);
  const dottedOverrides: Record<string, unknown> = {};
  const quoteConfigKey = (segment: string) =>
    /^[A-Za-z0-9_-]+$/.test(segment) ? segment : JSON.stringify(segment);
  function flattenConfig(configNode: unknown, keyPath: string[]) {
    if (
      configNode &&
      typeof configNode === "object" &&
      !Array.isArray(configNode) &&
      !(configNode instanceof Date)
    ) {
      for (const [name, child] of Object.entries(configNode))
        flattenConfig(child, [...keyPath, quoteConfigKey(name)]);
    } else dottedOverrides[keyPath.join(".")] = configNode;
  }
  for (const [name, child] of Object.entries(nativeConfig))
    flattenConfig(child, [quoteConfigKey(name)]);
  return dottedOverrides;
}
