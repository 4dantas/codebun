import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { didPodmanSucceed, imageIdPattern, RECIPE_LABEL, requirePodmanOutput, type LocalPodman } from "./podman";

const IMAGE_BUILD_TIMEOUT_MS = 45 * 60_000;
const IMAGE_CLEANUP_TIMEOUT_MS = 60_000;
const CONTEXT_REQUIRED_FILES = ["Containerfile", "guest/Cargo.toml", "guest/src/main.rs"];
const STAGE_LABEL = "org.codebun.autopilot.stage";
const BUILD_MARKER = "CODEBUN_AUTOPILOT_BUILD";
const DOWNLOADED_STAGE_BASE = /^FROM\s+(\S+)\s+AS\s+\S+$/gim;
const CONTEXT_PATH = /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;

export type RecipeFiles = Readonly<Record<string, string>>;

export function readRecipe(files: RecipeFiles) {
  for (const path of CONTEXT_REQUIRED_FILES) {
    if (!files[path]) throw new Error(`Autopiloto recipe is missing ${path}`);
  }
  const entries = Object.entries(files).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  if (entries.some(([path, source]) => !CONTEXT_PATH.test(path) ||
      path.split("/").some((part) => part === "." || part === "..") || !source))
    throw new Error("Autopiloto recipe contains an invalid file");
  const hash = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
  return { entries, hash, tag: `localhost/codebun-autopilot:${hash}` };
}

export type VmRecipe = ReturnType<typeof readRecipe>;

export async function findRecipeImage(podman: LocalPodman, recipe: VmRecipe, signal?: AbortSignal) {
  const image = await podman.execute(["image", "exists", recipe.tag], { signal });
  if (image.code === 1 && !image.timedOut && !image.truncated) return;
  if (!didPodmanSucceed(image)) throw new Error(image.stderr.trim() || "Could not check Autopiloto image");
  const inspection = await requirePodmanOutput(podman, [
    "image", "inspect", "--format", `{{.ID}} {{index .Labels "${RECIPE_LABEL}"}}`, recipe.tag,
  ], { signal });
  const [imageId, label] = inspection.split(/\s+/);
  const digest = imageIdPattern.exec(imageId)?.[1];
  if (!digest || label !== recipe.hash) throw new Error("Autopiloto image tag is already in use");
  return `sha256:${digest}`;
}

export async function prepareRecipeImage(podman: LocalPodman, recipe: VmRecipe, signal: AbortSignal) {
  const existing = await findRecipeImage(podman, recipe, signal);
  if (existing) return existing;
  const missingBases = await findMissingImages(podman, readDownloadedBases(recipe), signal);
  const directory = await mkdtemp(join(tmpdir(), "codebun-autopilot-image-"));
  try {
    const context = join(directory, "context");
    const authentication = join(directory, "auth.json");
    await Promise.all([
      writeFile(authentication, '{"auths":{}}', { mode: 0o600 }),
      writeRecipeFiles(context, recipe.entries),
    ]);
    const build = await podman.execute([
      "build", "--format=oci", "--pull=missing", "--http-proxy=false", "--layers=true", "--authfile", authentication,
      "--build-arg", `${BUILD_MARKER}=${process.pid}`,
      "--label", `${RECIPE_LABEL}=${recipe.hash}`, "--tag", recipe.tag, ".",
    ], { cwd: context, timeoutMs: IMAGE_BUILD_TIMEOUT_MS, keep: "tail", signal });
    if (build.code !== 0 || build.timedOut)
      throw new Error(build.stderr.trim() || "Could not build Autopiloto image");
    const image = await findRecipeImage(podman, recipe, signal);
    if (!image) throw new Error("Autopiloto image is missing after build");
    return image;
  } finally {
    await removeBuildLeftovers(podman, missingBases).catch((failure) => console.error("Autopiloto image cleanup:", failure));
    await rm(directory, { recursive: true, force: true });
  }
}

function readDownloadedBases(recipe: VmRecipe) {
  const containerfile = recipe.entries.find(([path]) => path === "Containerfile")?.[1] ?? "";
  return [...containerfile.matchAll(DOWNLOADED_STAGE_BASE)].map(([, base]) => base!);
}

async function findMissingImages(podman: LocalPodman, images: string[], signal: AbortSignal) {
  const missing: string[] = [];
  for (const image of images) {
    const lookup = await podman.execute(["image", "exists", image], { signal });
    if (lookup.code === 1) missing.push(image);
  }
  return missing;
}

function isOwnOrAbandonedBuild(builder?: string) {
  return !!builder && (Number(builder) === process.pid || !existsSync(`/proc/${builder}`));
}

async function listBuildContainers(podman: LocalPodman) {
  const rows = await requirePodmanOutput(podman, ["ps", "--all", "--external", "--no-trunc", "--format", "{{.Status}} {{.ID}}"]);
  const containers = rows.split(/\r?\n/).map((row) => row.split(" ")).filter(([status]) => status === "Storage").map(([, id]) => id!);
  if (!containers.length) return [];
  const [storage, driver] = (await requirePodmanOutput(podman, ["info", "--format", "{{.Store.GraphRoot}}\n{{.Store.GraphDriverName}}"])).split(/\r?\n/);
  const ours = await Promise.all(containers.map(async (id) => {
    const description = await readFile(join(storage!, `${driver}-containers`, id, "userdata/buildah.json"), "utf8").catch(() => "{}");
    return isOwnOrAbandonedBuild((JSON.parse(description) as { Args?: Record<string, string> }).Args?.[BUILD_MARKER]);
  }));
  return containers.filter((_, index) => ours[index]);
}

async function removeUnfinishedBuilds(podman: LocalPodman) {
  const options = { timeoutMs: IMAGE_CLEANUP_TIMEOUT_MS };
  const containers = await listBuildContainers(podman);
  if (containers.length) await requirePodmanOutput(podman, ["rm", "--force", ...containers], options);
  await requirePodmanOutput(podman, ["image", "prune", "--force", "--filter", `label=${STAGE_LABEL}`], options);
}

async function removeBuildLeftovers(podman: LocalPodman, missingBases: string[]) {
  await removeUnfinishedBuilds(podman);
  for (const base of missingBases) await requirePodmanOutput(podman, ["image", "rm", "--ignore", base], { timeoutMs: IMAGE_CLEANUP_TIMEOUT_MS });
}

async function writeRecipeFiles(context: string, entries: VmRecipe["entries"]) {
  for (const [path, source] of entries) {
    const destination = join(context, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, source);
  }
}

export async function removeRecipeImages(podman: LocalPodman, keepImage?: string) {
  const images = await requirePodmanOutput(podman, [
    "image", "ls", "--filter", `label=${RECIPE_LABEL}`, "--no-trunc", "--format", "{{.ID}}",
  ]);
  const ids = new Set(images.split(/\r?\n/).flatMap((row) => {
    const digest = imageIdPattern.exec(row)?.[1];
    return digest ? [`sha256:${digest}`] : [];
  }));
  for (const image of ids) {
    if (image !== keepImage) await requirePodmanOutput(podman, ["image", "rm", image], { timeoutMs: IMAGE_CLEANUP_TIMEOUT_MS });
  }
  await removeUnfinishedBuilds(podman);
}
