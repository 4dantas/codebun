import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isJpegCapture, maxJpegCharacters } from "../../contracts/live-frame";
import { runExecutorPodman } from "./podman-platform";

const CAPTURE_TIMEOUT_MS = 4000;
const displayId = z.string().uuid();
export const displayHeader = "X-CodeBun-Display";
export const displayPath = "/v1/display";
const workerDisplays = new Map<string, string>();

export function jobContainerName(screen: string = randomUUID()) {
  return "codebun-job-" + displayId.parse(screen);
}

export async function captureDesktop(screen: string, signal: AbortSignal) {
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
