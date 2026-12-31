import { CODEBUN_VERSION } from "../../domain/version";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpRelay } from "./oauth/relay";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { PortableMcp } from "../../domain/types";
import type { McpRegistryTestResult } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";

export interface UpstreamResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface UpstreamClient {
  listTools(): Promise<{ tools: Tool[] }>;
  callTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<{
    content: Array<Record<string, unknown>>;
    isError?: boolean;
  }>;
  listResources?: () => Promise<{ resources: UpstreamResource[] }>;
  readResource?: (params: {
    uri: string;
  }) => Promise<{ contents: Array<Record<string, unknown>> }>;
  close?: () => Promise<void>;
}

export type ConnectUpstream = (
  name: string,
  config: PortableMcp,
) => Promise<UpstreamClient>;

export const MCP_TIMEOUT_MS = 8_000;

class McpTimeoutError extends Error {}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new McpTimeoutError(`Timeout after ${timeoutMs}ms connecting ${label}`),
            ),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function defaultConnectUpstream(
  name: string,
  config: PortableMcp,
  timeoutMs: number,
): Promise<UpstreamClient> {
  const { client, transport } = createUpstreamConnection(name, config);
  try {
    await withTimeout(client.connect(transport), timeoutMs, name);
  } catch (error) {
    void client.close().catch(() => {});
    throw error;
  }

  return {
    listTools: () => client.listTools() as Promise<{ tools: Tool[] }>,
    callTool: (params) =>
      client.callTool(params) as Promise<{
        content: Array<Record<string, unknown>>;
        isError?: boolean;
      }>,
    listResources: () =>
      client.listResources() as Promise<{ resources: UpstreamResource[] }>,
    readResource: (params) =>
      client.readResource(params) as Promise<{
        contents: Array<Record<string, unknown>>;
      }>,
    close: () => client.close(),
  };
}

function createUpstreamConnection(name: string, config: PortableMcp, cwd?: string) {
  const client = new Client({ name: "codebun-proxy", version: CODEBUN_VERSION });
  const transport = config.type === "stdio"
    ? stdioTransport(name, config, cwd)
    : httpTransport(name, config);
  return { client, transport };
}

async function listUpstreamTools(client: Client): Promise<McpRegistryTestResult["tools"]> {
  const tools: McpRegistryTestResult["tools"] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools({ cursor });
    tools.push(...page.tools.map(({ name, description }) => ({ name, description })));
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

async function createRelayProbe(name: string, cwd?: string) {
  const relay = await createMcpRelay(name, cwd);
  const [transport, relayTransport] = InMemoryTransport.createLinkedPair();
  await relay.connect(relayTransport);
  const client = new Client({ name: "codebun-proxy", version: CODEBUN_VERSION });
  return { client, transport };
}

function requiresMcpSignIn(error: unknown) {
  if (error instanceof StreamableHTTPError) return error.code === 401;
  if (!(error instanceof McpError) || !error.data || typeof error.data !== "object") return false;
  return "needsSignIn" in error.data && error.data.needsSignIn === true;
}

export async function probeUpstreamMcp(
  name: string,
  config: PortableMcp,
  cwd?: string,
  usesOAuth = false,
): Promise<McpRegistryTestResult> {
  try {
    const { client, transport } = usesOAuth
      ? await createRelayProbe(name, cwd)
      : createUpstreamConnection(name, config, cwd);
    try {
      const tools = await withTimeout(client.connect(transport).then(() => listUpstreamTools(client)), MCP_TIMEOUT_MS, name);
      return { ok: true, tools };
    } finally {
      void client.close().catch(() => {});
    }
  } catch (error) {
    if (requiresMcpSignIn(error))
      return { ok: false, tools: [], needsSignIn: true, error: t("mcp.serverNeedsSignIn", { name }) };
    const key = error instanceof McpTimeoutError ? "mcp.testTimeout" : "mcp.testFailed";
    return { ok: false, tools: [], error: t(key, { name }) };
  }
}

function stdioTransport(name: string, config: PortableMcp, cwd?: string) {
  if (!config.command) throw new Error(`Missing stdio command for MCP ${name}`);
  return new StdioClientTransport({
    command: config.command,
    cwd,
    args: config.args ?? [],
    env: { ...process.env, ...(config.env ?? {}) } as Record<string, string>,
    stderr: "pipe",
  });
}

function httpTransport(name: string, config: PortableMcp) {
  if (!config.url) throw new Error(`Missing HTTP url for MCP ${name}`);
  const headers = config.headers ?? {};
  return new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: Object.keys(headers).length ? { headers } : undefined,
  });
}
