import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import type { ManagedMcp } from "../../../domain/mcp-registry";
import { t } from "../../../i18n/core";
import { mcpRegistryFile, readJsonArray, withRegistryFile, writeJson } from "../registry-files";
import { CodebunOAuthProvider } from "./client-provider";
import { assertCredentialDestination, credentialFetch } from "./credential-destination";
import { readOAuthCredentials, removeOAuthSignIn } from "./credentials";

export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const CALLBACK_PATH = "/callback";
const LOOPBACK_HOST = "127.0.0.1";

export interface McpSignIn {
  authorizationUrl: string;
  completion: Promise<void>;
}

const pendingSignIns = new Map<string, () => void>();

async function findOAuthServer(serverName: string) {
  const server = (await readJsonArray<ManagedMcp>(mcpRegistryFile())).find(
    (candidate) => candidate.name === serverName,
  );
  if (!server) throw new Error(t("registry.mcpNotFound", { name: serverName }));
  if (server.transport !== "http" || !server.url)
    throw new Error(t("mcp.oauthHttpOnly", { name: serverName }));
  assertCredentialDestination(server.url);
  return { ...server, url: server.url };
}

async function markServerAsOAuth(serverName: string) {
  await withRegistryFile(mcpRegistryFile(), async () => {
    const servers = await readJsonArray<ManagedMcp>(mcpRegistryFile());
    const server = servers.find((candidate) => candidate.name === serverName);
    if (!server || server.oauth) return;
    server.oauth = {};
    await writeJson(mcpRegistryFile(), servers);
  });
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

const callbackPage = (title: string, status: number) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>CodeBun</title><body style="font-family:sans-serif;padding:3rem"><h1>${escapeHtml(title)}</h1></body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );

interface CallbackOutcome {
  response: Response;
  finished?: { error?: Error };
}

async function answerCallback(
  request: Request,
  provider: CodebunOAuthProvider,
  server: ManagedMcp & { url: string },
): Promise<CallbackOutcome> {
  const callback = new URL(request.url);
  if (callback.pathname !== CALLBACK_PATH) return { response: new Response(null, { status: 404 }) };
  if (callback.searchParams.get("state") !== provider.expectedState)
    return { response: callbackPage(t("mcp.oauthStateMismatch"), 400) };
  const code = callback.searchParams.get("code");
  if (!code) {
    const error = new Error(
      t("mcp.oauthDenied", { reason: callback.searchParams.get("error") ?? "" }),
    );
    return { response: callbackPage(error.message, 400), finished: { error } };
  }
  try {
    await auth(provider, { serverUrl: server.url, authorizationCode: code, fetchFn: credentialFetch });
    await markServerAsOAuth(server.name);
    return { response: callbackPage(t("mcp.oauthSignedIn", { name: server.name }), 200), finished: {} };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    return { response: callbackPage(t("mcp.oauthFailed", { name: server.name }), 500), finished: { error: failure } };
  }
}

interface CallbackListener {
  redirectUrl: string;
  completion: Promise<void>;
  serve(provider: CodebunOAuthProvider): void;
  finish(error?: Error): void;
}

function openCallbackListener(
  server: ManagedMcp & { url: string },
  timeoutMs: number,
): CallbackListener {
  let settle: (error?: Error) => void = () => {};
  const completion = new Promise<void>((resolve, reject) => {
    settle = (error) => (error ? reject(error) : resolve());
  });
  completion.catch(() => {});
  let provider: CodebunOAuthProvider | undefined;
  const listener = Bun.serve({
    hostname: LOOPBACK_HOST,
    port: 0,
    fetch: async (request) => {
      if (!provider) return new Response(null, { status: 503 });
      const outcome = await answerCallback(request, provider, server);
      if (outcome.finished) finish(outcome.finished.error);
      return outcome.response;
    },
  });
  const timer = setTimeout(
    () => finish(new Error(t("mcp.oauthTimeout", { name: server.name }))),
    timeoutMs,
  );
  const finish = (error?: Error) => {
    clearTimeout(timer);
    void listener.stop();
    settle(error);
  };
  return {
    redirectUrl: `http://${LOOPBACK_HOST}:${listener.port}${CALLBACK_PATH}`,
    completion,
    serve: (signInProvider) => (provider = signInProvider),
    finish,
  };
}

async function requestAuthorizationUrl(
  server: ManagedMcp & { url: string },
  provider: CodebunOAuthProvider,
) {
  await auth(provider, {
    serverUrl: server.url,
    scope: server.oauth?.scopes?.join(" ") || undefined,
    fetchFn: credentialFetch,
  });
  if (!provider.authorizationUrl) throw new Error(t("mcp.oauthUnavailable", { name: server.name }));
  return provider.authorizationUrl.href;
}

export async function startMcpOAuthSignIn(
  serverName: string,
  timeoutMs = SIGN_IN_TIMEOUT_MS,
): Promise<McpSignIn> {
  const server = await findOAuthServer(serverName);
  pendingSignIns.get(serverName)?.();
  const listener = openCallbackListener(server, timeoutMs);
  const cancel = () => listener.finish(new Error(t("mcp.oauthCancelled", { name: serverName })));
  pendingSignIns.set(serverName, cancel);
  const forgetSignIn = () => {
    if (pendingSignIns.get(serverName) === cancel) pendingSignIns.delete(serverName);
  };
  listener.completion.then(forgetSignIn, forgetSignIn);
  try {
    const provider = new CodebunOAuthProvider({
      server,
      credentials: await readOAuthCredentials(serverName),
      redirectUrl: listener.redirectUrl,
      isSigningIn: true,
    });
    listener.serve(provider);
    return { authorizationUrl: await requestAuthorizationUrl(server, provider), completion: listener.completion };
  } catch (error) {
    listener.finish(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}

export async function signOutMcpOAuth(serverName: string) {
  pendingSignIns.get(serverName)?.();
  const server = (await readJsonArray<ManagedMcp>(mcpRegistryFile())).find(
    (candidate) => candidate.name === serverName,
  );
  if (!server) throw new Error(t("registry.mcpNotFound", { name: serverName }));
  await removeOAuthSignIn(server);
}
