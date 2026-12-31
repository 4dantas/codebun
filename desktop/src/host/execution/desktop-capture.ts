import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  isJpegCapture,
  maxJpegCharacters,
  remoteCapture,
} from "../../contracts/live-frame";
import { workerResponse } from "../machines/worker-response";
import { runExecutorPodman } from "./podman-platform";

export const CAPTURE_TIMEOUT_MS = 4000;
const SOCKET_REPLY_BYTES = maxJpegCharacters + '{"jpeg":""}'.length;
const displayId = z.string().uuid();
export const displayHeader = "X-CodeBun-Display";
export const displayPath = "/v1/display";
const workerDisplays = new Map<string, string>();
type RequestCapture = (signal: AbortSignal) => Promise<string | undefined>;
const liveDisplays = new Map<string, RequestCapture>();

export function jobContainerName(screen: string = randomUUID()) {
  return "codebun-job-" + displayId.parse(screen);
}

export async function captureDesktop(screen: string, signal: AbortSignal) {
  displayId.parse(screen);
  signal.throwIfAborted();
  const capture = liveDisplays.get(screen);
  if (capture) return capture(signal);
  const reply = await captureThroughWorkerSocket(screen, signal);
  if (reply) return reply.jpeg;
  return captureThroughPodmanExec(screen, signal);
}

async function workerSocket(screen: string, shouldCreate = false) {
  const owner = process.getuid?.();
  if (owner === undefined) return;
  const directory = `/tmp/codebun-displays-${owner}`;
  if (shouldCreate) await mkdir(directory, { recursive: true, mode: 0o700 });
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.uid !== owner || metadata.mode & 0o077)
    return;
  return join(directory, screen);
}

export async function registerLiveDisplay(
  screen: string,
  capture: RequestCapture,
) {
  displayId.parse(screen);
  liveDisplays.set(screen, capture);
  const server = await listenForWorkerCapture(screen, capture).catch(() => undefined);
  return async () => {
    liveDisplays.delete(screen);
    await server?.stop(true);
  };
}

async function listenForWorkerCapture(screen: string, capture: RequestCapture) {
  const unix = await workerSocket(screen, true);
  if (!unix) return;
  return Bun.serve({
    unix,
    fetch: async (request) =>
      Response.json({ jpeg: await capture(request.signal) }),
  });
}

async function captureThroughWorkerSocket(screen: string, signal: AbortSignal) {
  try {
    const unix = await workerSocket(screen);
    if (!unix) return;
    const response = await fetch("http://localhost/", {
      unix,
      signal: AbortSignal.any([signal, AbortSignal.timeout(CAPTURE_TIMEOUT_MS)]),
      redirect: "error",
    });
    return remoteCapture.parse(
      await workerResponse(response, SOCKET_REPLY_BYTES),
    );
  } catch (failure) {
    const { code, name } = failure as NodeJS.ErrnoException;
    if (name === "TimeoutError") return {};
    if (code !== "ENOENT" && code !== "ECONNREFUSED") throw failure;
  }
}

async function captureThroughPodmanExec(screen: string, signal: AbortSignal) {
  const capture = await runExecutorPodman(
    [
      "podman",
      "exec",
      jobContainerName(screen),
      "/usr/bin/import",
      "-display",
      ":99",
      "-window",
      "root",
      "-quality",
      "72",
      "jpeg:-",
    ],
    { signal, timeoutMs: CAPTURE_TIMEOUT_MS, maxOutput: maxJpegCharacters },
  );
  if (capture.code || capture.timedOut || capture.truncated) return;
  const jpeg = capture.stdout.toString("base64");
  if (isJpegCapture(jpeg)) return jpeg;
}

export function registerWorkerDisplay(key: string) {
  if (!displayId.safeParse(key).success || workerDisplays.has(key)) return;
  const screen = randomUUID();
  workerDisplays.set(key, screen);
  return { screen, close: () => workerDisplays.delete(key) };
}

export async function serveDisplay(request: Request) {
  const screen = workerDisplays.get(request.headers.get(displayHeader) ?? "");
  if (request.method !== "GET" || request.headers.has("origin") || !screen)
    return new Response(null, { status: 403 });
  const jpeg = await captureDesktop(screen, request.signal);
  return Response.json({ jpeg }, { headers: { "Cache-Control": "no-store" } });
}
