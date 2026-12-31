import { hostResources } from "../machines/resources";
import { readExecutorConfig } from "../execution/podman";
import { displayPath, serveDisplay } from "../execution/desktop-capture";
import { executionPath, maxRequestBytes, serveJob } from "../execution/transport";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { performRequest } from "./browser-request";
import { findChrome } from "./chrome-installations";
import { BrowserPage } from "./browser-page";
import { LiveChrome } from "./chrome";
import { browserCredentials, workerPath } from "./remote-browser";

const maximumSessions = 8;
const maxPayloadLength = 32768;
const idleTimeout = 120;
interface WorkerSession {
  page?: BrowserPage;
  busy: boolean;
  closed: boolean;
}

async function respond(socket: Bun.ServerWebSocket<WorkerSession>, message: string | Buffer) {
  const session = socket.data;
  if (session.busy || session.closed || typeof message !== "string") return socket.close();
  session.busy = true;
  try {
    if (!session.page) {
      session.page = new BrowserPage(await LiveChrome.launch());
      session.page.ended.addEventListener("abort", () => {
        if (!session.closed) socket.close();
      }, { once: true });
    }
    if (session.closed) return session.page.close();
    const reply = await performRequest(session.page, message);
    if (!session.closed) socket.send(JSON.stringify(reply));
  } catch {
    if (!session.page || session.page.closed) socket.close();
    else if (!session.closed) socket.send(JSON.stringify({ error: true }));
  } finally {
    session.busy = false;
  }
}

export function startBrowserWorker(hostname: string, port: number, directory: string) {
  return Bun.serve({
    hostname,
    port,
    tls: { ...browserCredentials(directory), requestCert: true },
    maxRequestBodySize: maxRequestBytes,
    fetch(request, server) {
      if (new URL(request.url).pathname === displayPath) return serveDisplay(request);
      if (
        request.method === "GET" && new URL(request.url).pathname === "/v1/status" &&
        request.headers.get("X-CodeBun-Browser") === "1" && !request.headers.has("origin")
      )
        return readExecutorConfig(directory).catch(() => undefined).then(config => Response.json({
          ...hostResources(), architecture: process.arch, browser: !!findChrome(), executor: !!config,
          engines: config && Object.keys(config.images),
        }));
      if (new URL(request.url).pathname === executionPath && existsSync(join(directory, "executor.json"))) {
        server.timeout(request, 0);
        return serveJob(request, directory);
      }
      if (
        request.headers.get("X-CodeBun-Browser") !== "1" ||
        request.headers.has("origin") ||
        new URL(request.url).pathname !== workerPath ||
        server.pendingWebSockets >= maximumSessions
      )
        return new Response(null, { status: 403 });
      if (!server.upgrade(request, { data: { busy: false, closed: false } }))
        return new Response(null, { status: 400 });
    },
    websocket: {
      data: {} as WorkerSession,
      maxPayloadLength,
      idleTimeout,
      message: respond,
      close(socket) {
        socket.data.closed = true;
        socket.data.page?.close();
      },
    },
  });
}

function isPort(port: string | undefined) {
  return !!port && /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

if (import.meta.main) {
  const [, , hostname, port, directory] = process.argv;
  if (!hostname || !directory || !isPort(port))
    throw new Error("Usage: bun desktop/src/host/live/browser-worker.ts HOST PORT TLS_DIRECTORY");
  const server = startBrowserWorker(hostname, Number(port), directory);
  const closeWorker = async () => {
    await server.stop(true);
    process.exit(0);
  };
  process.once("SIGINT", closeWorker);
  process.once("SIGTERM", closeWorker);
  console.log(`CodeBun browser worker on ${server.hostname}:${server.port}`);
}
