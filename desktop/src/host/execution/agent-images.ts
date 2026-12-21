import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { run } from "../../../../src/adapters/process/process";
import agent from "../../../executor/agent.mjs" with { type: "text" };
import recipe from "../../../executor/Containerfile" with { type: "text" };

export const supportedImageEngines: readonly string[] = [
  "codex",
  "claude",
  "opencode",
];

export function selectedImageEngines(selection: unknown) {
  if (!Array.isArray(selection) || !selection.length) return;
  const engines = supportedImageEngines.filter((engine) =>
    selection.includes(engine),
  );
  if (engines.length === selection.length) return engines;
}

function hashImageRecipe(engines: readonly string[]) {
  return createHash("sha256")
    .update(JSON.stringify([engines, recipe, agent]))
    .digest("hex");
}

function imageTag(recipeHash: string) {
  return `localhost/codebun-environment:${recipeHash}`;
}

export function currentImageTag(engines: readonly string[]) {
  return imageTag(hashImageRecipe(engines));
}

const BUILD_TIMEOUT_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 5000;
const SHA256_IMAGE_ID = /^(?:sha256:)?([a-f0-9]{64})$/;

type ImageCache = {
  images: Map<string, string>;
  pending: Map<string, Promise<string>>;
};

const imageCaches = new WeakMap<typeof run, ImageCache>();

export async function prepareAgentImage(
  selection: string | readonly string[],
  execute: typeof run,
): Promise<string> {
  const engines = selectedImageEngines(
    typeof selection === "string" ? [selection] : selection,
  );
  if (!engines) throw new Error("Unsupported agent selection");
  const recipeHash = hashImageRecipe(engines);
  const cache = imageCaches.get(execute) ?? {
    images: new Map<string, string>(),
    pending: new Map<string, Promise<string>>(),
  };
  imageCaches.set(execute, cache);
  const pending = cache.pending.get(recipeHash);
  if (pending) return pending;
  const preparation = resolveAgentImage(
    engines,
    recipeHash,
    execute,
    cache,
  ).finally(() => cache.pending.delete(recipeHash));
  cache.pending.set(recipeHash, preparation);
  return preparation;
}

async function resolveAgentImage(
  engines: string[],
  recipeHash: string,
  execute: typeof run,
  cache: ImageCache,
) {
  const rootless = await execute(
    ["podman", "info", "--format", "{{.Host.Security.Rootless}}"],
    { timeoutMs: CHECK_TIMEOUT_MS },
  );
  if (
    !didCommandSucceed(rootless) ||
    rootless.stdout.toString().trim() !== "true"
  )
    throw new Error("Rootless Podman required");

  const cachedId = cache.images.get(recipeHash);
  if (cachedId) {
    const image = await execute(["podman", "image", "exists", cachedId], {
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    if (didCommandSucceed(image)) return cachedId;
    if (image.code !== 1 || image.timedOut || image.truncated)
      throw new Error("Could not check the local agent image");
    cache.images.delete(recipeHash);
  }
  const imageId = await buildAgentImage(engines, recipeHash, execute);
  cache.images.set(recipeHash, imageId);
  return imageId;
}

function didCommandSucceed(command: Awaited<ReturnType<typeof run>>) {
  return command.code === 0 && !command.timedOut && !command.truncated;
}

async function buildAgentImage(
  engines: string[],
  recipeHash: string,
  execute: typeof run,
) {
  const directory = await mkdtemp(join(tmpdir(), "codebun-agent-image-"));
  const context = join(directory, "context");
  const idPath = join(directory, "image-id");
  const authPath = join(directory, "auth.json");
  try {
    await mkdir(context);
    await Promise.all([
      writeFile(join(context, "Containerfile"), recipe),
      writeFile(join(context, "agent.mjs"), agent),
      writeFile(authPath, '{"auths":{}}', { mode: 0o600 }),
    ]);
    const build = await execute(
      [
        "podman",
        "build",
        "--format=oci",
        "--pull=missing",
        "--http-proxy=false",
        "--layers=true",
        "--authfile",
        authPath,
        "--build-arg",
        `CODEBUN_IMAGE_ENGINES=${engines.join(" ")}`,
        "--label",
        `org.codebun.executor.recipe=${recipeHash}`,
        "--tag",
        imageTag(recipeHash),
        "--iidfile",
        idPath,
        ".",
      ],
      { cwd: context, timeoutMs: BUILD_TIMEOUT_MS, keep: "tail" },
    );
    if (build.code !== 0 || build.timedOut)
      throw new Error("Could not build the isolated environment", {
        cause: build.stderr.trim(),
      });
    return await readImageId(idPath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function readImageId(idPath: string) {
  const imageId = SHA256_IMAGE_ID.exec(
    (await readFile(idPath, "utf8")).trim(),
  )?.[1];
  if (!imageId) throw new Error("Podman returned an invalid agent image ID");
  return `sha256:${imageId}`;
}
