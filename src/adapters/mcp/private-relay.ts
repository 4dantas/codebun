import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ResultSchema, type JSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import type { PrivateServerOwner } from "../../ports/session-context";
import type { McpRegistryTestResult } from "../../domain/mcp-registry";
import type { BridgeConfig, PortableMcp } from "../../domain/types";
import { CODEBUN_VERSION } from "../../domain/version";
import { t } from "../../i18n/core";
import { controlRequest } from "./control-client";
import { assertCredentialDestination } from "./oauth/credential-destination";

interface ConnectionGrant {
  name: string;
  cwd: string;
  project: string;
  config: PortableMcp;
  once: boolean;
  persistent: boolean;
  isActive?(): Promise<boolean>;
  connectionId?: string;
  client?: Promise<Client>;
}

const grants = new WeakMap<PrivateServerOwner, Map<string, ConnectionGrant>>();
const CLIENT_TIMEOUT_MS = 15_000;

export function dropPrivateServers(actor: PrivateServerOwner, name?: string) {
  const connections = grants.get(actor);
  if (!connections) return false;
  let removed = false;
  for (const [token, grant] of connections) {
    if (name && grant.name !== name) continue;
    removed = true;
    connections.delete(token);
    void grant.client?.then((client) => client.close()).catch(() => {});
  }
  return removed;
}

export function registerPrivateServer(actor: PrivateServerOwner, grant: ConnectionGrant) {
  dropPrivateServers(actor, grant.name);
  const connections = grants.get(actor) ?? new Map<string, ConnectionGrant>();
  connections.set(randomUUID(), grant);
  grants.set(actor, connections);
}

export function privateServerLaunchers(actor: PrivateServerOwner, bridge: BridgeConfig, project: string) {
  const launchers: [string, PortableMcp][] = [];
  for (const [token, grant] of grants.get(actor) ?? []) {
    if (grant.project !== project || (grant.once && grant.client)) continue;
    launchers.push([
      grant.name,
      {
        type: "stdio",
        command: bridge.command,
        args: [...bridge.args, "private", token],
        env: {
          CODEBUN_CONTROL_SOCKET: bridge.env.CODEBUN_CONTROL_SOCKET!,
          CODEBUN_CONTROL_TOKEN: bridge.env.CODEBUN_CONTROL_TOKEN!,
        },
      },
    ]);
  }
  return launchers;
}

export function refreshPrivateServers(actor: PrivateServerOwner) {
  for (const grant of grants.get(actor)?.values() ?? []) {
    if (grant.persistent || (grant.once && grant.connectionId)) dropPrivateServers(actor, grant.name);
  }
}

async function connectPrivateServer({ name, config, cwd }: Pick<ConnectionGrant, "name" | "config" | "cwd">) {
  const client = new Client({ name, version: CODEBUN_VERSION });
  if (config.type === "http") assertCredentialDestination(config.url!);
  const transport =
    config.type === "stdio"
      ? new StdioClientTransport({
          command: config.command!,
          args: config.args,
          env: config.env,
          cwd,
          stderr: "ignore",
        })
      : new StreamableHTTPClientTransport(new URL(config.url!), {
          fetch: (address, init) => {
            if ((address instanceof Request ? address.url : String(address)) !== config.url)
              throw new Error(t("mcp.privateFailed"));
            return fetch(address, { ...init, redirect: "error" });
          },
          requestInit: { headers: config.headers },
        });
  try {
    await client.connect(transport, { timeout: CLIENT_TIMEOUT_MS });
    return client;
  } catch {
    await client.close().catch(() => {});
    throw new Error(t("mcp.privateFailed"));
  }
}

function redactPrivateResult(config: PortableMcp, response: unknown) {
  const credentials = Object.values(config.headers ?? config.env ?? {})
    .flatMap((secret) => [secret, secret.trim(), secret.trim().replace(/^(?:Bearer|Basic|Token)\s+/i, "")])
    .filter(Boolean);
  const redact = (text: string) =>
    credentials.reduce((remaining, secret) => remaining.replaceAll(secret, "[REDACTED]"), text);
  return JSON.parse(
    JSON.stringify(response, (key, part) => {
      if (redact(key) !== key) throw new Error(t("mcp.privateFailed"));
      return typeof part === "string" ? redact(part) : part;
    }),
  );
}

export async function probePrivateServer(
  name: string,
  config: PortableMcp,
  cwd: string,
): Promise<McpRegistryTestResult> {
  let client: Client | undefined;
  try {
    client = await connectPrivateServer({ name, config, cwd });
    const listed = await client.listTools({}, { timeout: CLIENT_TIMEOUT_MS });
    const tools = listed.tools.map(({ name, description }) => ({ name, description }));
    return { ok: true, tools: redactPrivateResult(config, tools) };
  } catch {
    return { ok: false, tools: [], error: t("mcp.testFailed", { name }) };
  } finally {
    await client?.close().catch(() => {});
  }
}

export function disconnectPrivateServer(actor: PrivateServerOwner, token: string, connectionId: string) {
  const grant = grants.get(actor)?.get(token);
  if (!grant || !connectionId || grant.connectionId !== connectionId) return;
  if (grant.once) return dropPrivateServers(actor, grant.name);
  void grant.client?.then((client) => client.close()).catch(() => {});
  delete grant.connectionId;
  delete grant.client;
}

export async function forwardPrivateRequest(
  actor: PrivateServerOwner,
  token: string,
  connectionId: string,
  request: JSONRPCRequest,
) {
  const grant = grants.get(actor)?.get(token);
  if (
    !grant ||
    actor.stopRequested ||
    !connectionId ||
    (grant.connectionId && grant.connectionId !== connectionId)
  )
    throw new Error(t("mcp.secretReferenceInvalid"));
  grant.connectionId = connectionId;
  try {
    if (grant.isActive && !(await grant.isActive())) {
      if (grants.get(actor)?.get(token) === grant) dropPrivateServers(actor, grant.name);
      throw new Error(t("mcp.secretReferenceInvalid"));
    }
    if (grants.get(actor)?.get(token) !== grant || grant.connectionId !== connectionId) throw new Error();
    grant.client ??= connectPrivateServer(grant);
    const client = await grant.client;
    if (grants.get(actor)?.get(token) !== grant) throw new Error();
    const response = await client.request({ method: request.method, params: request.params }, ResultSchema);
    return redactPrivateResult(grant.config, response);
  } catch {
    throw new Error(t("mcp.privateFailed"));
  }
}

export async function startPrivateRelay(token: string) {
  const server = new Server(
    { name: "codebun-private", version: CODEBUN_VERSION },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  const connectionId = randomUUID();
  server.fallbackRequestHandler = (request) =>
    controlRequest("private_mcp_rpc", { token, connectionId, request }, 0);
  process.stdin.once("end", () => {
    void controlRequest("private_mcp_disconnect", { token, connectionId }).catch(() => {});
  });
  await server.connect(new StdioServerTransport());
}
