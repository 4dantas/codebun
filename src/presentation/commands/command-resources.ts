import { inspectNativeResource } from "../../application/native-inspection";
import { mcpSessionState, type McpSessionState } from "../../domain/mcp-status";
import { mcpStatusLabel } from "./mcp-status";
import { join, resolve } from "node:path";
import { t } from "../../i18n/core";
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

type ResourceKind = "skill" | "plugin" | "mcp";

async function listResources(
  kind: ResourceKind,
  { core, interfaceActions }: CommandInvocation,
) {
  await openSessionIfSignedIn(core);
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
  return resources.map((resource) =>
    withMcpStatus(core, resource, inventory.get(resource.name)));
}

async function openSessionIfSignedIn(core: CommandInvocation["core"]) {
  if (core.main.session) return;
  const probe = await core.adapters[core.conversation.engine].probe();
  if (probe.available && probe.authenticated !== false)
    await core.switch(core.conversation.engine).catch(() => {});
}

type McpFile = { isMcpActive?: boolean; signIn?: string };

function mcpResourceState(
  core: CommandInvocation["core"],
  resource: Parameters<typeof mcpSessionState>[0] & { name: string },
  file: McpFile | undefined,
): McpSessionState {
  if (file?.isMcpActive === false) return "disabled";
  if (file?.signIn === "needs-sign-in") return "needs-auth";
  return core.main.pendingMcpChanges?.has(resource.name) ? "reload" : mcpSessionState(resource);
}

function withMcpStatus<Resource extends Parameters<typeof mcpResourceState>[1]>(
  core: CommandInvocation["core"],
  resource: Resource,
  file: McpFile | undefined,
) {
  const state = mcpResourceState(core, resource, file);
  if (state === "unknown" && file?.isMcpActive === undefined && !file?.signIn) return resource;
  const status = state === "unknown" && file?.signIn === "signed-in"
    ? [mcpStatusLabel(state), t("mcp.signedIn")].join(" · ")
    : mcpStatusLabel(state);
  return { ...resource, state, status };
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
