import { isIPv4 } from "node:net";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { t } from "../../../i18n/core";

function isLoopbackHost(hostname: string) {
  const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIPv4(host)) return host.startsWith("127.");
  return host === "::1";
}

export function isCredentialDestination(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHost(url.hostname);
}

export function assertCredentialDestination(address: string) {
  if (!isCredentialDestination(address)) throw new Error(t("mcp.oauthInsecureUrl"));
}

const requestAddress = (input: string | URL | Request) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

export const credentialFetch: FetchLike = (input, init) => {
  const address = requestAddress(input);
  if (!isCredentialDestination(address))
    return Promise.reject(new Error(t("mcp.oauthInsecureUrl")));
  return fetch(input, init);
};
