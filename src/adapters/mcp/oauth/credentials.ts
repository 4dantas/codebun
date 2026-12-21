import type { ManagedMcp, McpSignIn } from "../../../domain/mcp-registry";
import { mcpSecretAccount, secretStore } from "../secret-store";

const OAUTH_SECRET_KEYS = [
  "accessToken",
  "refreshToken",
  "expiresAt",
  "clientId",
  "clientSecret",
] as const;

export type OAuthSecretKey = (typeof OAUTH_SECRET_KEYS)[number];
export type StoredOAuthCredentials = Partial<Record<OAuthSecretKey, string>>;

const oauthAccount = (serverName: string, key: OAuthSecretKey) =>
  mcpSecretAccount(serverName, "oauth", key);

export async function readOAuthCredentials(serverName: string): Promise<StoredOAuthCredentials> {
  const store = secretStore();
  const values = await Promise.all(
    OAUTH_SECRET_KEYS.map((key) => store.read(oauthAccount(serverName, key))),
  );
  return Object.fromEntries(
    OAUTH_SECRET_KEYS.flatMap((key, index) => (values[index] ? [[key, values[index]]] : [])),
  );
}

export async function writeOAuthCredentials(
  serverName: string,
  credentials: StoredOAuthCredentials,
) {
  const store = secretStore();
  for (const key of OAUTH_SECRET_KEYS) {
    if (!(key in credentials)) continue;
    const secret = credentials[key];
    if (secret) await store.write(oauthAccount(serverName, key), secret);
    else await store.remove(oauthAccount(serverName, key));
  }
}

export async function hasOAuthToken(serverName: string): Promise<boolean> {
  const store = secretStore();
  const [accessToken, refreshToken, expiresAt] = await Promise.all([
    store.read(oauthAccount(serverName, "accessToken")),
    store.read(oauthAccount(serverName, "refreshToken")),
    store.read(oauthAccount(serverName, "expiresAt")),
  ]);
  const isAccessTokenValid = !!accessToken && (!expiresAt || Number(expiresAt) > Date.now());
  return !!refreshToken || isAccessTokenValid;
}

export async function isClientRegisteredBySignIn(server: ManagedMcp): Promise<boolean> {
  if (server.oauth?.clientId) return false;
  return !!await secretStore().read(oauthAccount(server.name, "clientId"));
}

export async function removeOAuthSignIn(server: ManagedMcp) {
  const keepsConfiguredSecret = !!server.oauth?.hasClientSecret && !await isClientRegisteredBySignIn(server);
  await writeOAuthCredentials(server.name, {
    accessToken: undefined,
    refreshToken: undefined,
    expiresAt: undefined,
    clientId: undefined,
    ...(keepsConfiguredSecret ? {} : { clientSecret: undefined }),
  });
}

export async function mcpSignInState(server: ManagedMcp): Promise<McpSignIn> {
  if (!server.oauth || server.transport !== "http") return "none";
  return (await hasOAuthToken(server.name)) ? "signed-in" : "needs-sign-in";
}
