import { CODEBUN_VERSION } from "../../../domain/version";
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ErrorCode,
  McpError,
  ResultSchema,
  type JSONRPCRequest,
  type Result,
} from "@modelcontextprotocol/sdk/types.js";
import { InvalidClientError, InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { ManagedMcp } from "../../../domain/mcp-registry";
import { t } from "../../../i18n/core";
import { listManagedMcps } from "../registry";
import { resolveManagedMcp } from "../registry-resolution";
import { CodebunOAuthProvider, McpSignInRequiredError } from "./client-provider";
import { assertCredentialDestination, credentialFetch } from "./credential-destination";
import { readOAuthCredentials } from "./credentials";

export const REFRESH_MARGIN_MS = 5 * 60_000;
const RELAY_REDIRECT_URL = "http://127.0.0.1/callback";

class OAuthUpstream {
  private client?: Promise<Client>;
  private preparingCredentials?: Promise<void>;

  constructor(
    private readonly server: ManagedMcp,
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly provider: CodebunOAuthProvider,
  ) {}

  async forward(request: JSONRPCRequest) {
    try {
      await this.prepareCredentials();
      return await this.sendRequest(request, true);
    } catch (error) {
      if (!isSignInFailure(error)) throw error;
      this.reset();
      throw new McpError(ErrorCode.InvalidRequest, t("mcp.signInRequired", { name: this.server.name }), { needsSignIn: true });
    }
  }

  private async sendRequest(request: JSONRPCRequest, canReconnect: boolean): Promise<Result> {
    const connection = this.connectedClient();
    const client = await connection;
    const sessionId = client.transport?.sessionId;
    try {
      return await client.request({ method: request.method, params: request.params }, ResultSchema);
    } catch (error) {
      if (!sessionId || !(error instanceof StreamableHTTPError) || error.code !== 404) throw error;
      if (this.client === connection) this.reset();
      if (!canReconnect) throw error;
      return this.sendRequest(request, false);
    }
  }

  private prepareCredentials() {
    this.preparingCredentials ??= this.reloadStoredCredentials()
      .then(() => this.refreshIfExpiring())
      .finally(() => { this.preparingCredentials = undefined; });
    return this.preparingCredentials;
  }

  private async reloadStoredCredentials() {
    const stored = await readOAuthCredentials(this.server.name);
    const credentials = this.provider.credentials;
    for (const key of Object.keys(credentials) as (keyof typeof credentials)[]) delete credentials[key];
    Object.assign(credentials, stored);
  }

  private async refreshIfExpiring() {
    const { accessToken, refreshToken, expiresAt } = this.provider.credentials;
    const remaining = expiresAt ? Number(expiresAt) - Date.now() : Infinity;
    if (accessToken && remaining > (refreshToken ? REFRESH_MARGIN_MS : 0)) return;
    if (!refreshToken) throw new McpSignInRequiredError(this.server.name);
    await auth(this.provider, { serverUrl: this.url, fetchFn: credentialFetch });
  }

  private connectedClient() {
    if (this.client) return this.client;
    const connection = this.connect();
    this.client = connection;
    const forget = () => {
      if (this.client === connection) this.client = undefined;
    };
    void connection.then((client) => { client.onclose = forget; }, forget);
    return connection;
  }

  private async connect() {
    const client = new Client({ name: "codebun-mcp-relay", version: CODEBUN_VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(this.url), {
      authProvider: this.provider,
      fetch: credentialFetch,
      ...(Object.keys(this.headers).length ? { requestInit: { headers: this.headers } } : {}),
    });
    try {
      await client.connect(transport);
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  private reset() {
    const client = this.client;
    this.client = undefined;
    void client?.then((connected) => connected.close()).catch(() => {});
  }

  async close() {
    await (await this.client?.catch(() => undefined))?.close();
  }
}

const SIGN_IN_FAILURES = [McpSignInRequiredError, UnauthorizedError, InvalidGrantError, InvalidClientError];

const isSignInFailure = (error: unknown) =>
  SIGN_IN_FAILURES.some((failure) => error instanceof failure);

async function openUpstream(serverName: string, cwd: string) {
  const server = (await listManagedMcps()).find((candidate) => candidate.name === serverName);
  if (!server) throw new Error(t("registry.mcpNotFound", { name: serverName }));
  const { config: upstream } = await resolveManagedMcp(server, cwd);
  if (upstream?.type !== "http" || !upstream.url)
    throw new Error(t("mcp.oauthHttpOnly", { name: serverName }));
  assertCredentialDestination(upstream.url);
  const provider = new CodebunOAuthProvider({
    server,
    credentials: await readOAuthCredentials(serverName),
    redirectUrl: RELAY_REDIRECT_URL,
    isSigningIn: false,
  });
  return new OAuthUpstream(server, upstream.url, upstream.headers ?? {}, provider);
}

export async function createMcpRelay(serverName: string, cwd = process.cwd()) {
  const upstream = await openUpstream(serverName, cwd);
  const server = new Server(
    { name: serverName, version: CODEBUN_VERSION },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  server.fallbackRequestHandler = (request) => upstream.forward(request);
  server.onclose = () => void upstream.close().catch(() => {});
  return server;
}

export async function startMcpRelay(serverName: string | undefined) {
  if (!serverName) throw new Error(t("mcp.relayServerMissing"));
  const server = await createMcpRelay(serverName);
  await server.connect(new StdioServerTransport());
  const shutDown = () => void server.close().finally(() => process.exit(0));
  process.stdin.once("end", shutDown);
  process.once("SIGINT", shutDown);
  process.once("SIGTERM", shutDown);
}
