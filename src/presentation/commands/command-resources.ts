import { readFile } from "node:fs/promises";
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
  if (!argumentText.startsWith("import")) return showResources("mcp", invocation);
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
    choices: commands.map((nativeCommand) => ({
      name: nativeCommand.name,
      description: nativeCommand.origin,
      value: nativeCommand.command || `/${nativeCommand.name}`,
    })),
    choose: (value) => runReportingErrors(() => core.send(value, true)),
  });
}

async function showResources(
  kind: "skill" | "plugin" | "mcp",
  { commandName, core, interfaceActions, runReportingErrors }: CommandInvocation,
) {
  if (!core.main.session) {
    const probe = await core.adapters[core.conversation.engine].probe();
    if (probe.available && probe.authenticated !== false)
      await core.switch(core.conversation.engine).catch(() => {});
  }
  const files = (
    await interfaceActions.workspaceDiscovery.inventory(core.conversation.workspace, core.conversation.engine)
  ).filter((file) => file.kind === kind);
  const native = await (
    core.main.session?.inspect?.(kind) || Promise.resolve([])
  ).catch(() => []);
  const resources = [
    ...native,
    ...files.filter((file) => !native.some((resource) => resource.name === file.name)),
  ];
  interfaceActions.modal({
    title: `${commandName.slice(1)} · ${core.conversation.engine}`,
    choices: resources.map((resource, index) => ({
      name: resource.name,
      description: `${resource.origin} · ${resource.status}`,
      value: String(index),
    })),
    choose: (value) => {
      const resource = resources[Number(value)]!;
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
