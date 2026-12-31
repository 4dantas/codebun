import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AutopilotInstallStage, AutopilotSetup } from "../../../contracts/autopilot";
import {
  findRecipeImage, prepareRecipeImage, readRecipe, removeRecipeImages, type RecipeFiles,
} from "./image";
import { didPodmanSucceed, imageIdPattern, type ContainerRuntime, type LocalPodman } from "./podman";
import {
  canPrepareKrun, installDownloadedKrun, resolveRuntime, type RuntimeDependencies,
} from "./runtime";
import { VmBootFailure } from "./session";

const RECEIPT_FILE = "installation.json";
const ROOTLESS_FORMAT = "{{.Host.Security.Rootless}}";

type InstallationReceipt = {
  recipeHash: string;
  image: string;
  runtime: ContainerRuntime["kind"];
};

interface InstallationDependencies {
  directory: string;
  runtime: RuntimeDependencies;
  recipe: RecipeFiles;
  testVm: (runtime: ContainerRuntime, image: string, signal: AbortSignal) => Promise<void>;
}

type InstallationOptions = {
  allowsSharedKernel: boolean;
  signal: AbortSignal;
  report: (stage: AutopilotInstallStage, isolation?: AutopilotSetup["isolation"]) => void;
};

export function setupFailure(error: unknown): AutopilotSetup {
  return { status: "failed", failure: error instanceof Error ? error.message : String(error) };
}

export async function requireRootlessPodman(podman: LocalPodman, signal?: AbortSignal) {
  const report = await podman.execute(["info", "--format", ROOTLESS_FORMAT], { signal });
  if (!didPodmanSucceed(report)) throw new Error(report.stderr.trim() || "Could not check Podman");
  if (report.stdout.toString().trim() !== "true") throw new Error("Autopiloto requires rootless Podman");
}

function runtimeIsolation(runtime: ContainerRuntime): NonNullable<AutopilotSetup["isolation"]> {
  return runtime.kind === "crun" ? "sharedKernel" : "microVm";
}

function isImageId(candidate: unknown) {
  return typeof candidate === "string" && imageIdPattern.test(candidate);
}

function isInstallationReceipt(receipt: any) {
  if (!receipt || !isImageId(receipt.recipeHash) || !isImageId(receipt.image)) return false;
  return ["systemKrun", "downloadedKrun", "crun"].includes(receipt.runtime);
}

export class AutopilotInstallation {
  constructor(private readonly dependencies: InstallationDependencies) {}

  async readInstalled(podman: LocalPodman, signal?: AbortSignal) {
    const receipt = await this.readReceipt();
    if (!receipt) return;
    const runtime = await resolveRuntime(receipt.runtime, this.dependencies.runtime);
    if (!runtime) return;
    const recipe = readRecipe(this.dependencies.recipe);
    if (recipe.hash !== receipt.recipeHash) return;
    const image = await findRecipeImage(podman, recipe, signal);
    if (image === receipt.image) return { runtime, image };
  }

  async findOutdated(podman: LocalPodman) {
    const receipt = await this.readReceipt();
    if (!receipt || await this.readInstalled(podman)) return;
    return { allowsSharedKernel: receipt.runtime === "crun" };
  }

  async setup(podman: LocalPodman): Promise<AutopilotSetup> {
    await requireRootlessPodman(podman);
    const installed = await this.readInstalled(podman);
    if (installed) return { status: "ready", isolation: runtimeIsolation(installed.runtime) };
    const runtime = this.dependencies.runtime;
    if (await resolveRuntime("systemKrun", runtime) ||
        await resolveRuntime("downloadedKrun", runtime) || await canPrepareKrun(runtime))
      return { status: "needsInstall", isolation: "microVm" };
    return { status: "needsSharedKernelConsent" };
  }

  async install(podman: LocalPodman, options: InstallationOptions): Promise<AutopilotSetup> {
    await requireRootlessPodman(podman, options.signal);
    const { signal, report } = options;
    const candidates = this.findRuntimes(options);
    let failure: unknown;
    let prepared: { recipeHash: string; image: string } | undefined;
    for await (const runtime of candidates) {
      signal.throwIfAborted();
      const isolation = runtimeIsolation(runtime);
      if (!prepared) {
        report("image", isolation);
        const recipe = readRecipe(this.dependencies.recipe);
        const image = await prepareRecipeImage(podman, recipe, signal);
        prepared = { recipeHash: recipe.hash, image };
      }
      report("test", isolation);
      try {
        await this.testRuntime(runtime, prepared.image, signal);
      } catch (error) {
        if (!(error instanceof VmBootFailure) || runtime.kind === "crun") throw error;
        failure = error;
        continue;
      }
      signal.throwIfAborted();
      await this.writeReceipt({ ...prepared, runtime: runtime.kind });
      await removeRecipeImages(podman, prepared.image).catch((failure) => console.error("Autopiloto image cleanup:", failure));
      return { status: "ready", isolation };
    }
    if (options.allowsSharedKernel) throw failure ?? new Error("Autopiloto could not find crun");
    return { status: "needsSharedKernelConsent", failure: failure instanceof Error ? failure.message : undefined };
  }

  private async testRuntime(runtime: ContainerRuntime, image: string, signal: AbortSignal) {
    const test = () => this.dependencies.testVm(runtime, image, signal);
    await test().catch((failure) => {
      if (!(failure instanceof VmBootFailure) || signal.aborted) throw failure;
      console.error("Autopiloto test:", failure);
      return test();
    });
  }

  removeReceipt() {
    return rm(join(this.dependencies.directory, RECEIPT_FILE), { force: true });
  }

  private async *findRuntimes(options: InstallationOptions) {
    const { signal, report } = options;
    const { runtime } = this.dependencies;
    const system = await resolveRuntime("systemKrun", runtime);
    if (system) yield system;
    const cached = await resolveRuntime("downloadedKrun", runtime);
    if (cached) yield cached;
    else if (await canPrepareKrun(runtime, signal)) {
      report("runtime", "microVm");
      const downloaded = await installDownloadedKrun(runtime, signal).catch((error) => {
        signal.throwIfAborted();
        return error as Error;
      });
      if ("kind" in downloaded) yield downloaded;
      else if (!options.allowsSharedKernel) throw downloaded;
    }
    if (options.allowsSharedKernel) {
      const sharedKernel = await resolveRuntime("crun", runtime);
      if (sharedKernel) yield sharedKernel;
    }
  }

  private async readReceipt(): Promise<InstallationReceipt | undefined> {
    try {
      const receipt = JSON.parse(await readFile(join(this.dependencies.directory, RECEIPT_FILE), "utf8"));
      if (isInstallationReceipt(receipt)) return receipt;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async writeReceipt(receipt: InstallationReceipt) {
    const { directory } = this.dependencies;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.${RECEIPT_FILE}-${randomUUID()}`);
    try {
      await writeFile(temporary, JSON.stringify(receipt), { mode: 0o600, flag: "wx" });
      await rename(temporary, join(directory, RECEIPT_FILE));
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
