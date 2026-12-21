import { CODEBUN_VERSION } from "../../domain/version";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpRelay } from "./oauth/relay";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { PortableMcp } from "../../domain/types";
import type { McpRegistryTestResult } from "../../domain/mcp-registry";
import { t } from "../../i18n/core";
import {
  activeManagedMcps,
  activeManagedSkills,
  readManagedSkill,
} from "./registry";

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

const MCP_TIMEOUT_MS = 8_000;

class McpTimeoutError extends Error {}

const BUILTIN_TOOLS: Tool[] = [
  {
    name: "codebun_list_skills",
    description:
      "List all CodeBun-managed skills currently enabled, including name, description and source path.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "codebun_read_skill",
    description:
      "Read the complete SKILL.md instructions for one CodeBun-managed skill by name.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Skill name returned by codebun_list_skills.",
        },
      },
      required: ["name"],
    },
  },
];

async function withTimeout<T>(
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

async function defaultConnectUpstream(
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

const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
});

const errorResult = (text: string) => ({ isError: true, ...textResult(text) });

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

async function readSkillResult(requestedName: unknown, projectPath?: string) {
  const skillName =
    typeof requestedName === "string" ? requestedName.trim() : "";
  if (!skillName) return errorResult("Skill name is required.");
  try {
    const { skill, content } = await readManagedSkill(skillName, projectPath);
    return textResult(`# Skill: ${skill.name}\n\n${content}`);
  } catch (error) {
    return errorResult(errorText(error));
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

export class McpProxyHub {
  readonly server: Server;
  readonly upstreams = new Map<string, UpstreamClient>();
  readonly errors = new Map<string, string>();
  private toolRoutes = new Map<string, { server: string; toolName: string }>();
  private resourceRoutes = new Map<string, string>();
  private connectUpstream: ConnectUpstream;
  private cwd?: string;
  private timeoutMs: number;

  constructor(
    options: {
      cwd?: string;
      timeoutMs?: number;
      connectUpstream?: ConnectUpstream;
    } = {},
  ) {
    this.cwd = options.cwd ?? process.cwd();
    this.timeoutMs = options.timeoutMs ?? MCP_TIMEOUT_MS;
    this.connectUpstream =
      options.connectUpstream ??
      ((name, config) => defaultConnectUpstream(name, config, this.timeoutMs));

    this.server = new Server(
      { name: "codebun-proxy", version: CODEBUN_VERSION },
      { capabilities: { tools: {}, prompts: {}, resources: {} } },
    );
    this.registerHandlers();
  }

  async refreshUpstreams(): Promise<void> {
    const configs = await activeManagedMcps(this.cwd);
    const wanted = new Set(
      Object.keys(configs).filter(
        (name) => name !== "codebun" && name !== "codebun-proxy",
      ),
    );

    for (const [name, client] of [...this.upstreams.entries()]) {
      if (!wanted.has(name)) {
        await client.close?.().catch(() => {});
        this.upstreams.delete(name);
      }
    }

    await Promise.all(
      [...wanted].map(async (name) => {
        if (this.upstreams.has(name)) return;
        const serverConfig = configs[name]!;
        try {
          const client = await withTimeout(
            this.connectUpstream(name, serverConfig),
            this.timeoutMs,
            name,
          );
          this.upstreams.set(name, client);
          this.errors.delete(name);
        } catch (error) {
          this.errors.set(name, errorText(error));
        }
      }),
    );
  }

  async listAggregatedTools(): Promise<Tool[]> {
    await this.refreshUpstreams();
    const tools: Tool[] = [...BUILTIN_TOOLS];
    const nextRoutes = new Map<string, { server: string; toolName: string }>();

    for (const [serverName, client] of this.upstreams) {
      try {
        const response = await withTimeout(
          client.listTools(),
          this.timeoutMs,
          `${serverName}:tools`,
        );
        for (const tool of response.tools ?? []) {
          const namespaced = `${serverName}__${tool.name}`;
          nextRoutes.set(namespaced, {
            server: serverName,
            toolName: tool.name,
          });
          tools.push({
            ...tool,
            name: namespaced,
            description: tool.description
              ? `[${serverName}] ${tool.description}`
              : `[${serverName}] ${tool.name}`,
          });
        }
      } catch (error) {
        this.errors.set(serverName, errorText(error));
      }
    }

    this.toolRoutes = nextRoutes;
    return tools;
  }

  async invokeTool(name: string, args: Record<string, unknown> = {}) {
    if (name === "codebun_list_skills") {
      const skills = await activeManagedSkills(this.cwd);
      return textResult(JSON.stringify(skills, null, 2));
    }
    if (name === "codebun_read_skill") return readSkillResult(args.name, this.cwd);
    return this.callUpstreamTool(name, args);
  }

  private async callUpstreamTool(name: string, args: Record<string, unknown>) {
    if (!this.toolRoutes.has(name)) {
      await this.listAggregatedTools();
    }
    const route = this.toolRoutes.get(name);
    if (!route) return errorResult(`Unknown tool: ${name}`);
    const client = this.upstreams.get(route.server);
    if (!client)
      return errorResult(`Upstream MCP ${route.server} is unavailable.`);
    return client.callTool({ name: route.toolName, arguments: args });
  }

  async listSkillPrompts() {
    const skills = await activeManagedSkills(this.cwd);
    return skills.map((skill) => ({
      name: `skill:${skill.name}`,
      description: skill.description || `CodeBun managed skill: ${skill.name}`,
    }));
  }

  async getSkillPrompt(promptName: string) {
    const skillName = promptName.startsWith("skill:")
      ? promptName.slice(6)
      : promptName;
    const { skill, content } = await readManagedSkill(skillName, this.cwd);
    return {
      description: skill.description || `CodeBun skill: ${skill.name}`,
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: content },
        },
      ],
    };
  }

  async listAggregatedResources(): Promise<UpstreamResource[]> {
    await this.refreshUpstreams();
    const resources: UpstreamResource[] = [];
    const nextRoutes = new Map<string, string>();
    for (const [serverName, client] of this.upstreams) {
      if (!client.listResources) continue;
      try {
        const response = await withTimeout(
          client.listResources(),
          this.timeoutMs,
          `${serverName}:resources`,
        );
        for (const resource of response.resources ?? []) {
          nextRoutes.set(resource.uri, serverName);
          resources.push(resource);
        }
      } catch {}
    }
    this.resourceRoutes = nextRoutes;
    return resources;
  }

  async readAggregatedResource(uri: string) {
    if (!this.resourceRoutes.has(uri)) {
      await this.listAggregatedResources();
    }
    const serverName = this.resourceRoutes.get(uri);
    const client = serverName ? this.upstreams.get(serverName) : undefined;
    if (!client?.readResource) {
      throw new Error(`Resource not found: ${uri}`);
    }
    return client.readResource({ uri });
  }

  private registerHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: await this.listAggregatedTools(),
    }));
    this.server.setRequestHandler(CallToolRequestSchema, async (request) =>
      this.invokeTool(
        request.params.name,
        (request.params.arguments ?? {}) as Record<string, unknown>,
      ),
    );
    this.server.setRequestHandler(ListPromptsRequestSchema, async () => ({
      prompts: await this.listSkillPrompts(),
    }));
    this.server.setRequestHandler(GetPromptRequestSchema, async (request) =>
      this.getSkillPrompt(request.params.name),
    );
    this.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: await this.listAggregatedResources(),
    }));
    this.server.setRequestHandler(ReadResourceRequestSchema, async (request) =>
      this.readAggregatedResource(request.params.uri),
    );
  }

  async close(): Promise<void> {
    await Promise.allSettled(
      [...this.upstreams.values()].map((client) => client.close?.()),
    );
    this.upstreams.clear();
  }
}

export async function startMcpProxy(options: { cwd?: string } = {}) {
  const hub = new McpProxyHub({ cwd: options.cwd });
  await hub.refreshUpstreams();
  const transport = new StdioServerTransport();
  await hub.server.connect(transport);
  const cleanup = () => {
    void hub.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
  return hub;
}
