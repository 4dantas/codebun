import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

interface FakeProvider {
  origin: string;
  registrations: Array<Record<string, unknown>>;
  tokenRequests: Array<Record<string, string>>;
  upstreamAuthorizations: string[];
  validAccessTokens: Set<string>;
  sessions: Map<string, WebStandardStreamableHTTPServerTransport>;
  initializations: number;
  isStateful: boolean;
  issueCode(authorizationUrl: string): string;
  stop(): void;
}

const sha256Base64Url = (text: string) => createHash("sha256").update(text).digest("base64url");

export function startFakeProvider(): FakeProvider {
  const codes = new Map<string, { challenge: string; redirectUri: string }>();
  let issuedTokens = 0;
  const fake = {
    registrations: [],
    tokenRequests: [],
    upstreamAuthorizations: [],
    validAccessTokens: new Set<string>(),
    sessions: new Map<string, WebStandardStreamableHTTPServerTransport>(),
    initializations: 0,
    isStateful: false,
  } as unknown as FakeProvider;
  const issueTokens = () => {
    issuedTokens += 1;
    const accessToken = `access-${issuedTokens}`;
    fake.validAccessTokens.add(accessToken);
    return Response.json({
      access_token: accessToken,
      refresh_token: `refresh-${issuedTokens}`,
      expires_in: 3600,
      token_type: "Bearer",
    });
  };
  const answerToken = async (request: Request) => {
    const form = Object.fromEntries(new URLSearchParams(await request.text()));
    fake.tokenRequests.push(form);
    if (form.grant_type === "refresh_token")
      return form.refresh_token === `refresh-${issuedTokens}`
        ? issueTokens()
        : Response.json({ error: "invalid_grant" }, { status: 400 });
    const issued = codes.get(form.code ?? "");
    const isValid =
      issued &&
      issued.redirectUri === form.redirect_uri &&
      sha256Base64Url(form.code_verifier ?? "") === issued.challenge;
    return isValid ? issueTokens() : Response.json({ error: "invalid_grant" }, { status: 400 });
  };
  const answerMcp = async (request: Request) => {
    const authorization = request.headers.get("authorization") ?? "";
    fake.upstreamAuthorizations.push(authorization);
    if (!fake.validAccessTokens.has(authorization.replace(/^Bearer /, "")))
      return new Response(null, {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="${fake.origin}/.well-known/oauth-protected-resource/mcp", scope="mcp"`,
        },
      });
    const sessionId = request.headers.get("mcp-session-id");
    if (sessionId) {
      const active = fake.sessions.get(sessionId);
      if (!active) return new Response(null, { status: 404 });
      return active.handleRequest(request);
    }
    const mcp = new McpServer({ name: "fake-upstream", version: "1.0.0" });
    mcp.tool("echo", "Repeats a word", async () => ({ content: [{ type: "text", text: "echoed" }] }));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: fake.isStateful ? () => String(++fake.initializations) : undefined,
      onsessioninitialized: (sessionId) => { fake.sessions.set(sessionId, transport); },
      enableJsonResponse: true,
    });
    await mcp.connect(transport);
    return transport.handleRequest(request);
  };
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({ resource: `${fake.origin}/mcp`, authorization_servers: [fake.origin], scopes_supported: ["mcp", "admin"] });
      if (pathname.startsWith("/.well-known/oauth-authorization-server"))
        return Response.json({
          issuer: fake.origin,
          authorization_endpoint: `${fake.origin}/authorize`,
          token_endpoint: `${fake.origin}/token`,
          registration_endpoint: `${fake.origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (pathname === "/register") {
        const registration = await request.json();
        fake.registrations.push(registration);
        return Response.json({ ...registration, client_id: "dynamic-client" }, { status: 201 });
      }
      if (pathname === "/token") return answerToken(request);
      if (pathname === "/mcp") return answerMcp(request);
      return new Response(null, { status: 404 });
    },
  });
  fake.origin = `http://127.0.0.1:${listener.port}`;
  fake.issueCode = (authorizationUrl) => {
    const authorization = new URL(authorizationUrl);
    const code = `code-${codes.size + 1}`;
    codes.set(code, {
      challenge: authorization.searchParams.get("code_challenge")!,
      redirectUri: authorization.searchParams.get("redirect_uri")!,
    });
    return code;
  };
  fake.stop = () => void listener.stop(true);
  return fake;
}
