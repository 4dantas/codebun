import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Coordinator } from "../../application/coordinator";
import { t } from "../../i18n/core";
import type { WorkspaceDiscovery } from "../../ports/workspace-discovery";
import type { CommandInvocation } from "./commands";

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

export async function useSkillFile({ argumentText, core }: CommandInvocation) {
  const path = resolve(argumentText);
  if (!argumentText || (await stat(path)).isDirectory()) throw new Error(t("cmd.skillUsage"));
  await readFile(path, "utf8");
  await core.send(
    `Use the skill at ${path}. Read it in full and resolve relative resources against its original package. Follow its workflow.`,
  );
}

interface NativeShortcut {
  core: Coordinator;
  line: string;
  commandName: string;
  argumentText: string;
  inventory: WorkspaceDiscovery["inventory"];
}

export async function runNativeShortcut(
  { core, line, commandName, argumentText, inventory }: NativeShortcut,
): Promise<void> {
  const slashName = commandName.slice(1);
  const nativeCommands =
    (await core.main.session?.inspect?.("command").catch(() => [])) || [];
  if (nativeCommands.some((resource) => resource.name === slashName)) {
    await core.send(line.trim(), true);
    return;
  }
  const matchedSkill = await findSkill(core, slashName, inventory);
  if (matchedSkill && await sendSkill(core, matchedSkill, argumentText)) return;
  throw new Error(t("cmd.notFound"));
}

async function findSkill(
  core: Coordinator,
  slashName: string,
  inventory: WorkspaceDiscovery["inventory"],
) {
  const nativeSkills =
    (await core.main.session?.inspect?.("skill").catch(() => [])) || [];
  const diskSkills = (
    await inventory(core.conversation.workspace, core.conversation.engine).catch(
      () => [],
    )
  ).filter((resource) => resource.kind === "skill");
  return (
    nativeSkills.find((resource) => resource.name === slashName) ??
    diskSkills.find((resource) => resource.name === slashName)
  );
}

async function sendSkill(
  core: Coordinator,
  skill: NonNullable<Awaited<ReturnType<typeof findSkill>>>,
  argumentText: string,
): Promise<boolean> {
  if ("command" in skill && skill.command) {
    await core.send(
      argumentText ? `${skill.command} ${argumentText}` : skill.command,
      true,
    );
    return true;
  }
  if (!skill.path) return false;
  await core.send(
    `Use the skill at ${join(skill.path, "SKILL.md")}. Read the complete file, preserving the original package directory for all relative references. Follow its workflow.${argumentText ? `\n\n${argumentText}` : ""}`,
  );
  return true;
}
