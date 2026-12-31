import { request } from "node:https";
import { z } from "zod";
import { t } from "../../i18n/core";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PUBLIC_BODY_BYTES = 4096;
const MAX_ADDRESS_LENGTH = 2048;
const HEADER_NAME = /^(?:authorization|x-[a-z\d-]+|api-key|apikey|private-token)$/i;
const authHeader = z
  .string()
  .regex(HEADER_NAME)
  .refine((name) => !/^x-(?:forwarded|real-ip|http-method)/i.test(name));

export const privateHttpsSchema = z
  .object({
    url: z.string().max(MAX_ADDRESS_LENGTH),
    method: z.enum(["HEAD", "GET", "POST"]).default("GET"),
    header: authHeader.default("Authorization"),
    scheme: z.enum(["Bearer", "Basic", "Token", "raw"]).default("Bearer"),
    body: z
      .string()
      .max(MAX_PUBLIC_BODY_BYTES)
      .optional()
      .describe("Public JSON text for POST. Never include credentials."),
  })
  .strict();

function namesItsOwnHost(address: string, parsed: URL) {
  const authority = /^https:\/\/([^/?#]+)/i.exec(address)?.[1]?.toLowerCase();
  if (!authority) return false;
  return authority === parsed.host || authority === parsed.hostname + ":443";
}

const hasAmbiguousText = (address: string) =>
  /[^\x21-\x7e]|[\\#]/.test(address) || address.endsWith("?");

const hasForbiddenParts = (parsed: URL) =>
  parsed.port === "0" || !!parsed.username || !!parsed.password;

export function privateHttpsUrl(address: string) {
  const parsed = new URL(address);
  if (
    !namesItsOwnHost(address, parsed) ||
    hasAmbiguousText(address) ||
    hasForbiddenParts(parsed) ||
    parsed.protocol !== "https:"
  )
    throw new Error(t("mcp.invalidToolInput"));
  return parsed.href;
}

type HttpAction = z.infer<typeof privateHttpsSchema>;

function sendPrivateRequest(action: HttpAction, headerValue: string) {
  return new Promise<{ status: number }>((resolve, reject) => {
    const headers = {
      [action.header]: headerValue,
      ...(action.body && { "content-type": "application/json" }),
    };
    const connection = request(
      action.url,
      {
        method: action.method,
        headers,
        agent: false,
        rejectUnauthorized: true,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      (response) => {
        const status = response.statusCode;
        response.destroy();
        if (status) resolve({ status });
        else reject(new Error(t("mcp.privateFailed")));
      },
    );
    connection.once("error", () => reject(new Error(t("mcp.privateFailed"))));
    connection.end(action.body);
  });
}

export function preparePrivateHttps(input: unknown, send = sendPrivateRequest) {
  const action = privateHttpsSchema.parse(input);
  action.url = privateHttpsUrl(action.url);
  action.header = action.header.toLowerCase();
  if (action.body !== undefined) {
    if (action.method !== "POST" || Buffer.byteLength(action.body) > MAX_PUBLIC_BODY_BYTES)
      throw new Error(t("mcp.invalidToolInput"));
    JSON.parse(action.body);
  }
  return {
    destination: action.url,
    operation: [action.method, action.header, action.scheme, action.body].filter(Boolean).join(" · "),
    async execute(secret: string) {
      if (/[^\x20-\x7e]/.test(secret) || !secret.trim()) throw new Error(t("mcp.secretRequired"));
      const credential = action.scheme === "raw" ? secret : action.scheme + " " + secret;
      const { status } = await send(action, credential).catch(() => {
        throw new Error(t("mcp.privateFailed"));
      });
      return { status };
    },
  };
}
