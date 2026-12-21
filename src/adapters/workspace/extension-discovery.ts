import { t } from "../../i18n/core";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { parse as jsonc } from "jsonc-parser";
import * as toml from "@iarna/toml";
import type { EngineId, RootFolder, Workspace } from "../../domain/types";
import { agentManifests, agentManifest } from "../engines/manifest";
import type { Extension } from "./extensions";
import { parseFrontmatter } from "../mcp/skills";

type ExtensionSource = Pick<Extension, "path" | "origin">;

export async function scanNativeExtensions(
  result: Extension[],
  workspace: Workspace,
  engine: EngineId,
) {
  const home = homedir();
  for (const source of extensionSources(workspace, engine, home)) {
    await scanExtensionDirectories(result, source);
    await scanNativeMcpConfigs(result, source, engine);
  }
  for (const root of workspace.folders.filter((folder) => folder.available)) {
    await scanWorkspaceExtensions(result, root, engine);
  }
  if (engine === "claude") await scanClaudePlugins(result, home);
}

function extensionSources(
  workspace: Workspace,
  engine: EngineId,
  home: string,
) {
  const { configDirectory, extraUserDirectories = [] } = agentManifest(engine);
  return [
    { path: join(home, ".agents"), origin: "user shared" },
    {
      path: join(home, configDirectory),
      origin: `user ${engine}`,
    },
    ...workspace.folders
      .filter((folder) => folder.available)
      .flatMap((folder) => [
        { path: join(folder.path, ".agents"), origin: folder.name },
        {
          path: join(folder.path, configDirectory),
          origin: folder.name,
        },
      ]),
    ...extraUserDirectories.map((directory) => ({
      path: join(home, directory),
      origin: `user ${engine}`,
    })),
  ];
}

async function scanExtensionDirectories(
  result: Extension[],
  source: ExtensionSource,
) {
  for (const [subdirectory, kind] of [
    ["skills", "skill"],
    ["agents", "agent"],
    ["plugins", "plugin"],
  ] as const) {
    const extensionDirectory = join(source.path, subdirectory);
    for (const candidate of await readdir(extensionDirectory, {
      withFileTypes: true,
    }).catch(() => [])) {
      if (
        candidate.name.startsWith(".") ||
        ["cache", "marketplaces", "repos"].includes(candidate.name)
      )
        continue;
      const path = join(extensionDirectory, candidate.name);
      if (
        kind === "skill" &&
        !(await stat(join(path, "SKILL.md")).catch(() => null))
      )
        continue;
      const isDirectory =
        candidate.isDirectory() ||
        (candidate.isSymbolicLink() &&
          !!(await stat(path).catch(() => null))?.isDirectory());
      if (isDirectory || candidate.name.endsWith(".md"))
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

async function readSkillDescription(skillDirectory: string) {
  const markdown = await readFile(join(skillDirectory, "SKILL.md"), "utf8").catch(() => "");
  return parseFrontmatter(markdown).description;
}

async function scanNativeMcpConfigs(
  extensions: Extension[],
  source: ExtensionSource,
  engine: EngineId,
) {
  const files = new Set([
    "config.toml",
    "settings.json",
    ...agentManifest(engine).mcpConfig.configDirectoryFiles.filter(
      (file) => !file.includes("/"),
    ),
  ]);
  for (const file of files) {
    const path = join(source.path, file);
    try {
      const configText = await readFile(path, "utf8");
      const config: any = file.endsWith("toml")
        ? toml.parse(configText)
        : jsonc(configText);
      for (const name of Object.keys(
        config?.mcp_servers || config?.mcpServers || config?.mcp?.servers || {},
      ))
        extensions.push({
          kind: "mcp",
          name,
          path,
          origin: source.origin,
          status: t("ext.nativeConfig"),
        });
    } catch {}
  }
}

async function scanWorkspaceExtensions(
  result: Extension[],
  root: RootFolder,
  engine: EngineId,
) {
  for (const file of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
    const path = join(root.path, file);
    if (await stat(path).catch(() => null))
      result.push({
        kind: "instruction",
        name: file,
        path,
        origin: root.name,
        status: t("ext.folderScope"),
      });
  }
  if (engine === "cursor") await scanCursorRules(result, root);
  const projectFiles = engine === "opencode" ? agentManifest(engine).mcpConfig.projectFiles : [];
  for (const file of [".mcp.json", ".vscode/mcp.json", ...projectFiles]) {
    const path = join(root.path, file);
    try {
      const config = jsonc(await readFile(path, "utf8"));
      for (const name of Object.keys(
        config?.mcpServers || config?.servers || config?.mcp?.servers || {},
      ))
        result.push({
          kind: "mcp",
          name,
          path,
          origin: root.name,
          status: file.startsWith(".vscode")
            ? t("ext.ideFormat")
            : t("ext.nativeConfig"),
        });
    } catch {}
  }
}

async function scanCursorRules(extensions: Extension[], root: RootFolder) {
  const rulesDirectory = agentManifests.cursor.rulesDirectory!;
  const cursorRulesDirectory = join(root.path, rulesDirectory);
  for (const ruleFile of await readdir(cursorRulesDirectory, {
    withFileTypes: true,
  }).catch(() => []))
    if (ruleFile.isFile() && /\.mdc?$/.test(ruleFile.name))
      extensions.push({
        kind: "instruction",
        name: `${rulesDirectory}/${ruleFile.name}`,
        path: join(cursorRulesDirectory, ruleFile.name),
        origin: root.name,
        status: t("ext.folderScope"),
      });
  const legacy = join(root.path, ".cursorrules");
  if (await stat(legacy).catch(() => null))
    extensions.push({
      kind: "instruction",
      name: ".cursorrules",
      path: legacy,
      origin: root.name,
      status: t("ext.folderScope"),
    });
}

async function scanClaudePlugins(extensions: Extension[], home: string) {
  const claudeRegistry = join(
    home,
    agentManifests.claude.configDirectory,
    "plugins/installed_plugins.json",
  );
  try {
    const installedPlugins = JSON.parse(await readFile(claudeRegistry, "utf8"));
    for (const [name, installedVersions] of Object.entries(
      installedPlugins.plugins || {},
    )) {
      for (const plugin of installedVersions as any[])
        extensions.push({
          kind: "plugin",
          name,
          path: plugin.installPath,
          origin: plugin.scope || "claude",
          status: t("ext.nativeRegistry"),
        });
    }
  } catch {}
}
