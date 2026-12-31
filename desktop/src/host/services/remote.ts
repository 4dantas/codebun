import { textIn, type CoreKey } from "../../../../src/i18n/core";
import type { Locale } from "../../../../src/i18n";
import { networkInterfaces } from "node:os";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import {
  remoteCommands,
  type RemoteAddress,
  type RemoteRequest,
  type RemoteStatus,
} from "../../contracts/remote";

export function privateAddress(address: string) {
  const octets = address
    .replace(/^::ffff:/, "")
    .split(".")
    .map(Number);
  if (octets.length !== 4 || !octets.every(isOctet)) return false;
  return isPrivateRange(octets[0]!, octets[1]!);
}

function isOctet(value: number) {
  return Number.isInteger(value) && value >= 0 && value <= 255;
}

function isPrivateRange(first: number, second: number) {
  if (first === 10 || first === 127) return true;
  if (first === 192) return second === 168;
  if (first === 172) return second >= 16 && second <= 31;
  return first === 169 && second === 254;
}
const virtualInterfaceName =
  /^(docker|veth|br-|virbr|podman|tun|tap|wg|ppp|zt|tailscale|utun)/;

export function lanAddresses(): RemoteAddress[] {
  return Object.entries(networkInterfaces())
    .flatMap(([name, addresses]) =>
      (addresses ?? [])
        .filter(
          (candidate) =>
            !candidate.internal &&
            candidate.family === "IPv4" &&
            privateAddress(candidate.address),
        )
        .map(({ address }) => ({ name, address })),
    )
    .sort(
      (first, second) =>
        Number(virtualInterfaceName.test(first.name)) -
        Number(virtualInterfaceName.test(second.name)),
    );
}

const maxRequestBytes = 64 * 1024;
const maxStoredReceipts = 512;
const qrImageWidth = 392;

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const failure = (error: string, status: number) =>
  Response.json({ error }, { status, headers });

async function readRemoteRequest(request: Request): Promise<RemoteRequest | Response> {
  let remoteRequest: RemoteRequest;
  try {
    remoteRequest = await request.json();
  } catch {
    return failure("Invalid JSON", 400);
  }
  if (!remoteRequest || !remoteCommands.includes(remoteRequest.name))
    return failure("Command unavailable remotely", 403);
  if (
    typeof remoteRequest.requestId !== "string" ||
    !/^[a-zA-Z0-9-]{16,80}$/.test(remoteRequest.requestId)
  )
    return failure("Invalid request id", 400);
  return remoteRequest;
}

export class RemoteConnection {
  private server?: Bun.Server<undefined>;
  private token?: string;
  private url?: string;
  private qr?: string;
  private pending?: Promise<RemoteStatus>;
  private generation = 0;
  private receipts = new Map<string, Promise<Response>>();
  constructor(
    private options: {
      assets: string;
      call(request: RemoteRequest): Promise<unknown>;
      addresses?: () => RemoteAddress[];
      locale?: () => Locale;
    },
  ) {}
  private localized(key: CoreKey) {
    return textIn(this.options.locale?.() ?? "pt", key);
  }
  status(): RemoteStatus {
    return {
      enabled: !!this.server,
      addresses: (this.options.addresses ?? lanAddresses)(),
      address: this.server?.hostname,
      url: this.url,
      qr: this.qr,
    };
  }
  start(address: string): Promise<RemoteStatus> {
    if (this.pending) return this.pending;
    if (this.server) return Promise.resolve(this.status());
    const generation = ++this.generation;
    this.pending = this.open(address, generation).finally(() => {
      if (generation === this.generation) this.pending = undefined;
    });
    return this.pending;
  }
  private async open(address: string, generation: number) {
    if (
      !this.status().addresses.some(
        (candidate) => candidate.address === address,
      ) ||
      !privateAddress(address)
    )
      throw new Error(
        this.localized("remoteHost.network"),
      );
    if (!(await Bun.file(join(this.options.assets, "remote.html")).exists()))
      throw new Error(
        this.localized("remoteHost.update"),
      );
    const QRCode = await import("qrcode");
    if (generation !== this.generation) return this.status();
    this.token = randomBytes(32).toString("hex");
    this.server = Bun.serve({
      hostname: address,
      port: 0,
      maxRequestBodySize: maxRequestBytes,
      fetch: (request, server) =>
        this.handle(request, server.requestIP(request)?.address),
    });
    this.url = `http://${address}:${this.server.port}/remote.html#token=${this.token}`;
    try {
      const svg = await QRCode.toString(this.url, {
        type: "svg",
        errorCorrectionLevel: "M",
        margin: 4,
        width: qrImageWidth,
      });
      if (generation === this.generation)
        this.qr = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
    } catch (error) {
      if (generation === this.generation) this.stop();
      throw error;
    }
    return this.status();
  }
  stop() {
    this.generation++;
    this.pending = undefined;
    this.server?.stop(true);
    this.server = undefined;
    this.token = this.url = this.qr = undefined;
    this.receipts.clear();
    return this.status();
  }
  async handle(request: Request, peer?: string): Promise<Response> {
    if (!this.server || !peer || !privateAddress(peer))
      return failure("Forbidden", 403);
    const url = new URL(request.url);
    const origin = `http://${this.server.hostname}:${this.server.port}`;
    if (
      url.origin !== origin ||
      (request.headers.get("host") &&
        request.headers.get("host") !== new URL(origin).host)
    )
      return failure("Forbidden", 403);
    const requestOrigin = request.headers.get("origin");
    if (requestOrigin && requestOrigin !== origin)
      return failure("Forbidden", 403);
    if (url.pathname === "/api/remote") return this.handleCommand(request);
    return this.serveAsset(request, url);
  }
  private hasValidToken(request: Request) {
    const token =
      request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    return (
      !!this.token &&
      /^[a-f0-9]{64}$/.test(token) &&
      timingSafeEqual(Buffer.from(token), Buffer.from(this.token))
    );
  }
  private async handleCommand(request: Request): Promise<Response> {
    if (request.method !== "POST") return failure("Method not allowed", 405);
    if (!this.hasValidToken(request))
      return failure(
        this.localized("remoteHost.scan"),
        401,
      );
    const generation = this.generation;
    const remoteRequest = await readRemoteRequest(request);
    if (generation !== this.generation)
      return failure(this.localized("remoteHost.scan"), 401);
    if (remoteRequest instanceof Response) return remoteRequest;
    return (
      await this.respondOnce(remoteRequest, remoteRequest.requestId!)
    ).clone();
  }
  private respondOnce(
    remoteRequest: RemoteRequest,
    requestId: string,
  ): Promise<Response> {
    const isRepeatSafe = ["ready", "sessions", "taskDetail"].includes(
      remoteRequest.name,
    );
    const previousResponse = isRepeatSafe
      ? undefined
      : this.receipts.get(requestId);
    if (previousResponse) return previousResponse;
    const response = this.options
      .call(remoteRequest)
      .then((commandResult) =>
        Response.json({ result: commandResult ?? null }, { headers }),
      )
      .catch((error) =>
        failure(error instanceof Error ? error.message : String(error), 400),
      );
    if (!isRepeatSafe) this.receipts.set(requestId, response);
    if (this.receipts.size > maxStoredReceipts)
      this.receipts.delete(this.receipts.keys().next().value!);
    return response;
  }
  private async serveAsset(request: Request, url: URL): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD")
      return failure("Method not allowed", 405);
    const path = url.pathname === "/" ? "/remote.html" : url.pathname;
    if (
      path !== "/remote.html" &&
      !/^\/assets\/[\w.-]+\.(js|css|woff2?|png|svg)$/.test(path)
    )
      return failure("Not found", 404);
    try {
      const assetDirectory = await realpath(this.options.assets);
      const filePath = await realpath(resolve(assetDirectory, `.${path}`));
      if (!filePath.startsWith(assetDirectory + sep))
        return failure("Not found", 404);
      const file = Bun.file(filePath);
      return new Response(request.method === "HEAD" ? null : file, {
        headers: { ...headers, "Content-Type": file.type },
      });
    } catch {
      return failure("Not found", 404);
    }
  }
}
