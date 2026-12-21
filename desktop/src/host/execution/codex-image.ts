import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExecutorPodman } from "./podman-platform";
import type { run } from "../../../../src/adapters/process/process";
import agent from "../../../executor/agent.mjs" with { type: "text" };
import recipe from "../../../executor/Containerfile" with { type: "text" };

export const CODEX_IMAGE = "localhost/codebun-codex:1";
const BUILD_TIMEOUT_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 5000;
let pendingBuild: Promise<void> | undefined;

export function prepareCodexImage(engine: string) {
  if (engine !== "codex") throw new Error("Expected the Codex agent");
  pendingBuild ??= buildCodexImage(runExecutorPodman).finally(() => {
    pendingBuild = undefined;
  });
  return pendingBuild;
}

export async function buildCodexImage(execute: typeof run) {
  const rootless = await execute(
    ["podman", "info", "--format", "{{.Host.Security.Rootless}}"],
    { timeoutMs: CHECK_TIMEOUT_MS },
  );
  if (rootless.code !== 0 || rootless.stdout.toString().trim() !== "true")
    throw new Error("Rootless Podman required");
  const image = await execute(["podman", "image", "exists", CODEX_IMAGE], {
    timeoutMs: CHECK_TIMEOUT_MS,
  });
  if (image.code === 0) return;
  if (image.code !== 1 || image.timedOut)
    throw new Error("Could not check the local Codex image");
  const directory = await mkdtemp(join(tmpdir(), "codebun-codex-image-"));
  try {
    await writeFile(join(directory, "Containerfile"), recipe);
    await writeFile(join(directory, "agent.mjs"), agent);
    const build = await execute(
      ["podman", "build", "--tag", CODEX_IMAGE, "."],
      { cwd: directory, timeoutMs: BUILD_TIMEOUT_MS },
    );
    if (build.code !== 0 || build.timedOut)
      throw new Error("Could not build the local Codex image");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
