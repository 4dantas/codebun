import { inspectNativeResource } from "../../application/native-inspection";
import { mcpSessionState, type McpSessionState } from "../../domain/mcp-status";
import { mcpStatusLabel } from "./mcp-status";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Coordinator } from "../../application/coordinator";
import { t } from "../../i18n/core";
import type { WorkspaceDiscovery } from "../../ports/workspace-discovery";
import type { CommandInvocation } from "./commands";

export function showSkills(invocation: CommandInvocation) {
  return showResources("skill", invocation);
}

export function showPlugins(invocation: CommandInvocation) {
  return showResources("plugin", invocation);
}

export async function openMcp(invocation: CommandInvocation) {
  const { argumentText, core } = invocation;
  if (!/^import(?:\s|$)/.test(argumentText)) return showResources("mcp", invocation);
  const file = argumentText.slice(6).trim();
  if (!file) throw new Error(t("cmd.mcpImportUsage"));
  await core.importMcp(resolve(file));
}

export async function showNativeCommands({ argumentText, core, interfaceActions, runReportingErrors }: CommandInvocation) {
  if (!core.main.session) await core.switch(core.conversation.engine);
  const commands = (await core.main.session?.inspect?.("command")) || [];
  if (argumentText) {
    const name = argumentText.split(" ")[0];
    if (!commands.some((nativeCommand) => nativeCommand.name === name))
      throw new Error(t("cmd.nativeNotAnnounced"));
    await core.send(`/${argumentText}`, true);
    return;
  }
  interfaceActions.modal({
    title: t("cmd.nativeTitle"),
    text: commands.length ? undefined : t("cmd.noResources"),
    choices: commands.map((nativeCommand) => ({
      name: nativeCommand.name,
      description: nativeCommand.origin,
      value: nativeCommand.command || `/${nativeCommand.name}`,
    })),
    choose: (value) => runReportingErrors(() => core.send(value, true)),
  });
}

type ResourceKind = "skill" | "plugin" | "mcp";

async function listResources(
  kind: ResourceKind,
  { core, interfaceActions }: CommandInvocation,
) {
  if (!core.main.session) {
    const probe = await core.adapters[core.conversation.engine].probe();
    if (probe.available && probe.authenticated !== false)
      await core.switch(core.conversation.engine).catch(() => {});
  }
  const files = (
    await interfaceActions.workspaceDiscovery.inventory(core.conversation.workspace, core.conversation.engine, kind)
  ).filter((file) => file.kind === kind);
  const native = kind === "mcp"
    ? await inspectNativeResource(core.main.session, kind) ?? []
    : await (core.main.session?.inspect?.(kind) ?? Promise.resolve([])).catch(() => []);
  const resources = [
    ...native,
    ...files.filter((file) => !native.some((resource) => resource.name === file.name)),
  ];
  if (kind !== "mcp") return resources;
  const inventory = new Map(files.map((file) => [file.name, file]));
  return resources.map((resource) => {
    const file = inventory.get(resource.name);
    const state: McpSessionState = file?.isMcpActive === false ? "disabled"
      : file?.signIn === "needs-sign-in" ? "needs-auth"
      : core.main.pendingMcpChanges?.has(resource.name) ? "reload" : mcpSessionState(resource);
    if (state === "unknown" && file?.isMcpActive === undefined && !file?.signIn) return resource;
    const status = state === "unknown" && file?.signIn === "signed-in"
      ? [mcpStatusLabel(state), t("mcp.signedIn")].join(" · ")
      : mcpStatusLabel(state);
    return { ...resource, state, status };
  });
}

async function showResources(kind: ResourceKind, invocation: CommandInvocation) {
  const { argumentText, commandName, core, interfaceActions, runReportingErrors } = invocation;
  const resources = await listResources(kind, invocation);
  if (kind === "mcp") {
    const selected = resources.find((server) => server.name === argumentText);
    if (selected && interfaceActions.mcpActions)
      return interfaceActions.modal(await interfaceActions.mcpActions(selected));
  }
  interfaceActions.modal({
    title: `${commandName.slice(1)} · ${core.conversation.engine}`,
    text: resources.length ? undefined : t("cmd.noResources"),
    choices: resources.map((resource, index) => ({
      name: resource.name,
      description: `${resource.origin} · ${resource.status}`,
      value: String(index),
    })),
    choose: (value) => {
      const resource = resources[Number(value)];
      if (!resource) return;
      if (resource.kind === "mcp" && interfaceActions.mcpActions)
        return interfaceActions.mcpActions(resource).then(interfaceActions.modal);
      if (resource.kind === "skill") {
        if ("command" in resource && resource.command)
          runReportingErrors(() => core.send(resource.command!, true));
        else if (resource.path)
          runReportingErrors(() =>
            core.send(
              `Use the skill at ${join(resource.path!, "SKILL.md")}. Read the complete file, preserving the original package directory for all relative references. Follow its workflow.`,
            ),
          );
      } else
        interfaceActions.modal({
          title: resource.name,
          text: `${resource.origin}\n${resource.path || t("cmd.resourceAnnounced")}\n${resource.status}\n\n${t("cmd.resourceNote")}`,
        });
    },
  });
}

export async function useSkillFile({ argumentText, core }: CommandInvocation) {
  const path = resolve(argumentText);
  if (!argumentText || (await stat(path)).isDirectory()) throw new Error(t("cmd.skillUsage"));
  await readFile(path, "utf8");
  await core.send(
    `Use the skill at ${path}. Read it in full and resolve relative resources against its original package. Follow its workflow.`,
  );
}

export async function runNativeShortcut(
  core: Coordinator,
  line: string,
  commandName: string,
  argumentText: string,
  inventory: WorkspaceDiscovery["inventory"],
): Promise<void> {
  const slashName = commandName.slice(1);
  const nativeCommands =
    (await core.main.session?.inspect?.("command").catch(() => [])) || [];
  if (nativeCommands.some((resource) => resource.name === slashName)) {
    await core.send(line.trim(), true);
    return;
  }
  const nativeSkills =
    (await core.main.session?.inspect?.("skill").catch(() => [])) || [];
  const diskSkills = (
    await inventory(core.conversation.workspace, core.conversation.engine).catch(
      () => [],
    )
  ).filter((resource) => resource.kind === "skill");
  const matchedSkill =
    nativeSkills.find((resource) => resource.name === slashName) ??
    diskSkills.find((resource) => resource.name === slashName);
  if (matchedSkill) {
    if ("command" in matchedSkill && matchedSkill.command) {
      await core.send(
        argumentText ? `${matchedSkill.command} ${argumentText}` : matchedSkill.command,
        true,
      );
      return;
    }
    if (matchedSkill.path) {
      await core.send(
        `Use the skill at ${join(matchedSkill.path, "SKILL.md")}. Read the complete file, preserving the original package directory for all relative references. Follow its workflow.${argumentText ? `\n\n${argumentText}` : ""}`,
      );
      return;
    }
  }
  throw new Error(t("cmd.notFound"));
}
