import { mcpStatusLabel } from "../../../../src/presentation/commands/mcp-status";
import { mcpAgent, mcpWorkspace, queueMcpChanges } from "./mcp-access";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import { discoverAgentMcps } from "../../../../src/adapters/mcp/agent-mcp-discovery";
import { isCredentialDestination } from "../../../../src/adapters/mcp/oauth/credential-destination";
import { mcpSignInState } from "../../../../src/adapters/mcp/oauth/credentials";
import { signOutMcpOAuth, startMcpOAuthSignIn } from "../../../../src/adapters/mcp/oauth/sign-in";
import { isManagedMcpActive, listManagedMcps, upsertManagedMcp } from "../../../../src/adapters/mcp/registry";
import { testManagedMcp } from "../../../../src/adapters/mcp/registry-inspection";
import { activeRoot } from "../../../../src/domain/workspace";
import { errorMessage } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { McpSelection, Modal } from "../../../../src/presentation/commands/commands";
import type { HostOptions } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";

interface ConnectionContext {
  readonly core: DesktopSession;
  liveSessions(): Iterable<DesktopSession>;
  readonly options: Pick<HostOptions, "openExternal" | "emit">;
}

function notifyConnection(context: ConnectionContext, kind: "info" | "error", text: string) {
  context.options.emit("toast", { kind, text });
}

export async function openMcpSignIn(context: ConnectionContext, name: string) {
  const server = (await listManagedMcps()).find((server) => server.name === name);
  const attempt = await startMcpOAuthSignIn(name);
  try {
    if (context.options.openExternal(attempt.authorizationUrl) === false)
      throw new Error(t("mcp.browserFailed"));
  } catch (error) {
    attempt.cancel();
    throw error;
  }
  notifyConnection(context, "info", t("mcp.browserPending", { name }));
  void attempt.completion.then(() => {
    queueMcpChanges(context, name, server);
    context.options.emit("mcpRegistryChanged", null);
    notifyConnection(context, "info", t("mcp.loginComplete", { name }));
  }, (error) => notifyConnection(context, "error", errorMessage(error)));
  return { authorizationUrl: attempt.authorizationUrl };
}

export async function disconnectMcp(context: ConnectionContext, name: string) {
  await signOutMcpOAuth(name);
  queueMcpChanges(context, name);
  context.options.emit("mcpRegistryChanged", null);
  notifyConnection(context, "info", t("mcp.logoutComplete", { name }));
}

function importableUrl(matches: Awaited<ReturnType<typeof discoverAgentMcps>>) {
  const [server] = matches;
  const url = server?.url;
  if (matches.length !== 1 || !url || !isCredentialDestination(url)) return;
  const needsCredentials = server.unsupported || Object.keys(server.headers ?? {}).length || new URL(url).search;
  if (!needsCredentials) return url;
}

async function nativeServerActions(context: ConnectionContext, resource: McpSelection, projectPath: string): Promise<Modal> {
  const { name, origin, status } = resource;
  const engine = agentManifest(context.core.conversation.engine).name;
  const matches = (await discoverAgentMcps({ projectPaths: [projectPath] }))
    .filter((server) => server.name === name && server.agents.includes(engine));
  const url = importableUrl(matches);
  if (!url) {
    return {
      title: name,
      text: [origin, resource.path, status, t("cmd.resourceNote")].filter(Boolean).join("\n"),
    };
  }
  return {
    title: name,
    text: [origin, url, projectPath].join("\n"),
    choices: [{ name: t("mcp.addAndLogin"), value: "import" }],
    choose: async (choice) => {
      if (choice !== "import") return;
      await upsertManagedMcp({ name, url, enabled: true, transport: "http", scope: "project", projectPath }, { createOnly: true });
      await openMcpSignIn(context, name);
    },
  };
}

export async function mcpActions(context: ConnectionContext, resource: McpSelection): Promise<Modal> {
  const { name } = resource;
  const projectPath = activeRoot(context.core.conversation.workspace).path;
  const server = (await listManagedMcps()).find((candidate) => candidate.name === name);
  if (!server) return nativeServerActions(context, resource, projectPath);
  if (!isManagedMcpActive(server, projectPath))
    return { title: name, text: [mcpWorkspace(context.core), t("mcp.inactive", { name })].join("\n") };
  return managedServerActions(context, resource, { server, projectPath });
}

interface ManagedServerTarget {
  server: Awaited<ReturnType<typeof listManagedMcps>>[number];
  projectPath: string;
}

interface SignInState {
  signedIn: boolean;
  canSignIn: boolean;
}

function serverChoices({ signedIn, canSignIn }: SignInState) {
  const choices = [];
  if (canSignIn && !signedIn) choices.push({ name: t("mcp.login"), value: "login" });
  choices.push({ name: t("mcp.test"), value: "test" });
  if (signedIn) choices.push({ name: t("mcp.logout"), value: "logout" });
  return choices;
}

async function reportServerTest(context: ConnectionContext, name: string, projectPath: string) {
  const tested = await testManagedMcp(name, projectPath);
  const summary = tested.ok ? t("codex.mcpTools", { count: tested.tools.length }) : tested.error;
  notifyConnection(context, tested.ok ? "info" : "error", summary ?? t("mcp.testFailed", { name }));
}

async function managedServerActions(
  context: ConnectionContext,
  resource: McpSelection,
  { server, projectPath }: ManagedServerTarget,
): Promise<Modal> {
  const { name } = resource;
  const signedIn = await mcpSignInState(server) === "signed-in";
  const canSignIn = server.transport === "http" && isCredentialDestination(server.url ?? "");
  const host = canSignIn ? new URL(server.url!).origin : undefined;
  return {
    title: name,
    text: [
      host,
      mcpWorkspace(context.core),
      [mcpAgent(context.core, context.core.main.engine), mcpStatusLabel(resource.state ?? "unknown")].join(" · "),
      signedIn && t("mcp.signedIn"),
    ].filter(Boolean).join("\n"),
    choices: serverChoices({ signedIn, canSignIn }),
    choose: async (choice) => {
      if (choice === "login" && canSignIn && !signedIn) await openMcpSignIn(context, name);
      if (choice === "logout" && signedIn) await disconnectMcp(context, name);
      if (choice === "test") await reportServerTest(context, name, projectPath);
    },
  };
}
