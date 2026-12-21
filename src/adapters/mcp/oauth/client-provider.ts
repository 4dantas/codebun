import { randomBytes } from "node:crypto";
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { ManagedMcp } from "../../../domain/mcp-registry";
import { t } from "../../../i18n/core";
import { writeOAuthCredentials, type StoredOAuthCredentials } from "./credentials";

const STATE_BYTES = 16;
const MILLISECONDS_PER_SECOND = 1000;

export class McpSignInRequiredError extends Error {
  constructor(serverName: string) {
    super(t("mcp.signInRequired", { name: serverName }));
  }
}

export interface CodebunOAuthProviderOptions {
  server: ManagedMcp;
  credentials: StoredOAuthCredentials;
  redirectUrl: string;
  isSigningIn: boolean;
}

export class CodebunOAuthProvider implements OAuthClientProvider {
  readonly expectedState = randomBytes(STATE_BYTES).toString("base64url");
  authorizationUrl?: URL;
  private registeredClient?: OAuthClientInformationMixed;
  private verifier = "";
  private discovery?: OAuthDiscoveryState;

  constructor(private readonly options: CodebunOAuthProviderOptions) {}

  get credentials() {
    return this.options.credentials;
  }

  get redirectUrl() {
    return this.options.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    const scopes = this.options.server.oauth?.scopes;
    return {
      client_name: "CodeBun",
      redirect_uris: [this.options.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(scopes?.length ? { scope: scopes.join(" ") } : {}),
    };
  }

  state() {
    return this.expectedState;
  }

  private get configuredClient(): OAuthClientInformationMixed | undefined {
    const clientId = this.options.server.oauth?.clientId;
    if (!clientId) return undefined;
    const clientSecret = this.options.server.oauth?.hasClientSecret
      ? this.credentials.clientSecret
      : undefined;
    return { client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) };
  }

  private get storedClient(): OAuthClientInformationMixed | undefined {
    const { clientId, clientSecret } = this.credentials;
    if (!clientId) return undefined;
    return {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      ...this.discoveredIssuer,
    };
  }

  clientInformation() {
    if (this.configuredClient) return this.configuredClient;
    return this.options.isSigningIn ? this.registeredClient : this.storedClient;
  }

  saveClientInformation(client: OAuthClientInformationMixed) {
    if (this.options.isSigningIn && !this.configuredClient) this.registeredClient = client;
  }

  private get discoveredIssuer() {
    const issuer = this.discovery?.authorizationServerUrl;
    return issuer ? { issuer } : {};
  }

  tokens(): OAuthTokens | undefined {
    if (this.options.isSigningIn) return undefined;
    const { accessToken, refreshToken } = this.credentials;
    if (!accessToken && !refreshToken) return undefined;
    return {
      access_token: accessToken ?? "",
      token_type: "Bearer",
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      ...this.discoveredIssuer,
    } as OAuthTokens;
  }

  async saveTokens(tokens: OAuthTokens) {
    const expiresAt = tokens.expires_in
      ? String(Date.now() + tokens.expires_in * MILLISECONDS_PER_SECOND)
      : undefined;
    await this.persist({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? (this.options.isSigningIn ? undefined : this.credentials.refreshToken),
      expiresAt,
      ...(this.options.isSigningIn ? this.registeredClientCredentials() : {}),
    });
  }

  private registeredClientCredentials(): StoredOAuthCredentials {
    if (this.configuredClient || !this.registeredClient) return {};
    return {
      clientId: this.registeredClient.client_id,
      clientSecret: this.registeredClient.client_secret,
    };
  }

  private async persist(update: StoredOAuthCredentials) {
    Object.assign(this.options.credentials, update);
    if (!this.options.isSigningIn) await writeOAuthCredentials(this.options.server.name, update);
  }

  redirectToAuthorization(authorizationUrl: URL) {
    if (!this.options.isSigningIn) throw new McpSignInRequiredError(this.options.server.name);
    this.authorizationUrl = authorizationUrl;
  }

  saveCodeVerifier(codeVerifier: string) {
    this.verifier = codeVerifier;
  }

  codeVerifier() {
    return this.verifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.discovery = state;
  }

  discoveryState() {
    return this.discovery;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "discovery") this.discovery = undefined;
  }
}
