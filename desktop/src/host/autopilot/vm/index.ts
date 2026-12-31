import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { killProcessGroup, run } from "../../../../../src/adapters/process/process";
import { downloadVerified } from "../../../../../src/adapters/process/verified-download";
import {
  findAutopilotMemoryRefusal,
  isAutopilotMemoryLow,
  parseLinuxMemory,
  type AutopilotMemory,
} from "../../../../../src/domain/autopilot/memory";
import type { AutopilotSetup } from "../../../contracts/autopilot";
import { ScreenVmMemoryError, type ScreenVmOptions, type ScreenVms } from "../screen-vm";
import { removeRecipeImages, type RecipeFiles } from "./image";
import { AutopilotInstallation, requireRootlessPodman, setupFailure } from "./installation";
import {
  canOpenKvm, getContainerOwner, isCodeBunPeerPort, readLinuxProcessStart,
  removeAbandonedContainers, type ReadProcessStart,
} from "./linux-host";
import type { NetworkPolicyOptions, ResolveAddresses } from "./network-policy";
import { selectAutopilotPlatform } from "./platform";
import {
  createContainerName, createLocalPodman, defaultSpawnVm, prepareProfileVolume, removeProfileVolumes,
  type ContainerLaunch, type ContainerRuntime, type LocalPodman,
} from "./podman";
import { AutopilotVm } from "./session";
import type { ConnectTcp } from "./tcp";

const TEST_MEMORY_MIB = 2048;
const TEST_TIMEOUT_SECONDS = 75;
const TEST_SCREENSHOT_TIMEOUT_MS = 15_000;

export interface ScreenVmsDependencies {
  platform?: string;
  architecture?: string;
  directory?: string;
  pid?: number;
  findExecutable?: (name: string) => string | null;
  execute?: typeof run;
  spawnVm?: typeof defaultSpawnVm;
  killProcess?: typeof killProcessGroup;
  download?: typeof downloadVerified;
  canOpenKvm?: () => Promise<boolean>;
  readMemory?: () => Promise<AutopilotMemory>;
  readProcessStart?: ReadProcessStart;
  recipe: RecipeFiles;
  launchArguments: readonly string[];
  isCodeBunPort?: (port: number) => boolean;
  resolveAddresses?: ResolveAddresses;
  isHostAddress?: NetworkPolicyOptions["isHostAddress"];
  lookupNat64?: NetworkPolicyOptions["lookupNat64"];
  connectTcp?: ConnectTcp;
}

type VmStart = {
  options: ScreenVmOptions;
  runtime: ContainerRuntime;
  image: string;
  timeoutSeconds?: number;
};

const readMemory = async () => parseLinuxMemory(await readFile("/proc/meminfo", "utf8"));

function throwFirstFailure(outcomes: PromiseSettledResult<unknown>[]) {
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
}

export function createScreenVms(dependencies: ScreenVmsDependencies): ScreenVms {
  return new AutopilotScreenVms(dependencies);
}

class AutopilotScreenVms implements ScreenVms {
  private readonly watchers = new Set<() => void>();
  private readonly running = new Set<AutopilotVm>();
  private readonly memoryReservations = new Map<AutopilotVm, number>();
  private readonly readMemory: () => Promise<AutopilotMemory>;
  private readonly readProcessStart: ReadProcessStart;
  private readonly findExecutable: (name: string) => string | null;
  private readonly directory: string;
  private readonly runtimeDirectory: string;
  private readonly installation: AutopilotInstallation;
  private latestSetup?: AutopilotSetup;
  private pendingInstall?: { controller: AbortController; installation: Promise<void> };
  private pendingUninstall?: Promise<AutopilotSetup>;
  private pendingLaunch = Promise.resolve();
  private startLifetime = new AbortController();

  constructor(private readonly dependencies: ScreenVmsDependencies) {
    this.directory = dependencies.directory ?? join(homedir(), ".local/share/codebun/autopilot");
    this.runtimeDirectory = join(this.directory, "runtime");
    this.readMemory = dependencies.readMemory ?? readMemory;
    this.readProcessStart = dependencies.readProcessStart ?? readLinuxProcessStart;
    this.findExecutable = dependencies.findExecutable ?? ((name) => Bun.which(name));
    this.installation = new AutopilotInstallation({
      directory: this.directory,
      runtime: {
        architecture: dependencies.architecture ?? process.arch,
        runtimeDirectory: this.runtimeDirectory,
        execute: dependencies.execute ?? run,
        findExecutable: this.findExecutable,
        canOpenKvm: dependencies.canOpenKvm ?? canOpenKvm,
        download: dependencies.download ?? downloadVerified,
      },
      recipe: dependencies.recipe,
      testVm: (runtime, image, signal) => this.testVm(runtime, image, signal),
    });
  }

  async setup(): Promise<AutopilotSetup> {
    if (this.pendingUninstall) return this.pendingUninstall;
    const host = this.selectHost();
    if ("status" in host) return host;
    if (this.latestSetup && this.latestSetup.status !== "ready") return this.latestSetup;
    return this.installation.setup(host).catch(setupFailure);
  }

  async install({ allowsSharedKernel = false }: { allowsSharedKernel?: boolean }): Promise<AutopilotSetup> {
    await this.pendingUninstall;
    if (this.pendingInstall) return this.latestSetup!;
    const host = this.selectHost();
    if ("status" in host) return host;
    const controller = new AbortController();
    const installation = Promise.resolve().then(async () => {
      const setup = await this.installation.install(host, {
        allowsSharedKernel,
        signal: controller.signal,
        report: (stage, isolation) => this.publish({ status: "installing", stage, isolation }),
      }).catch(setupFailure);
      this.pendingInstall = undefined;
      if (!controller.signal.aborted) this.publish(setup);
    });
    this.pendingInstall = { controller, installation };
    const setup: AutopilotSetup = { status: "installing", stage: "runtime" };
    this.publish(setup);
    return setup;
  }

  uninstall() {
    if (!this.pendingUninstall)
      this.pendingUninstall = Promise.resolve().then(() => this.uninstallResources())
        .catch(setupFailure).then((setup) => {
          this.pendingUninstall = undefined;
          this.publish(setup);
          return setup;
        });
    return this.pendingUninstall;
  }

  async isMemoryLow() {
    return this.isLinux() && isAutopilotMemoryLow(await this.readMemory());
  }

  async start(options: ScreenVmOptions) {
    if (this.pendingUninstall) throw new Error("Autopiloto is uninstalling");
    const signal = AbortSignal.any([options.signal, this.startLifetime.signal]);
    signal.throwIfAborted();
    const host = this.selectHost();
    if ("status" in host) throw new Error(`Autopiloto setup: ${host.status}`);
    await requireRootlessPodman(host, signal);
    const installed = await this.installation.readInstalled(host, signal);
    if (!installed) throw new Error("Autopiloto is not installed");
    return this.startVm(host, { ...installed, options: { ...options, signal } });
  }

  async findOutdatedInstallation() {
    const host = this.selectHost();
    return "status" in host ? undefined : this.installation.findOutdated(host);
  }

  async removeLeftovers() {
    const host = this.selectHost();
    if (!("status" in host)) await removeAbandonedContainers(host, this.readProcessStart);
  }

  async forgetLogins(loginProfileId: string) {
    const host = this.selectHost();
    if ("status" in host) return;
    await this.finishStoppingVms();
    await removeProfileVolumes(host, loginProfileId);
  }

  onSetupChange(showChange: () => void) {
    this.watchers.add(showChange);
    return () => { this.watchers.delete(showChange); };
  }

  private isLinux() {
    return selectAutopilotPlatform(this.dependencies.platform ?? process.platform) === "linux";
  }

  private selectHost(): LocalPodman | AutopilotSetup {
    if (!this.isLinux())
      return { status: "unsupported" };
    const executable = this.findExecutable("podman");
    if (!executable) return { status: "missingPodman" };
    return createLocalPodman(executable, this.dependencies.execute ?? run, this.dependencies.spawnVm ?? defaultSpawnVm);
  }

  private publish(setup: AutopilotSetup) {
    this.latestSetup = setup;
    for (const showChange of this.watchers) {
      try { showChange(); } catch { continue; }
    }
  }

  private async uninstallResources(): Promise<AutopilotSetup> {
    const interrupted = this.pendingInstall;
    interrupted?.controller.abort();
    this.startLifetime.abort();
    await interrupted?.installation;
    await this.pendingLaunch;
    const stops = await Promise.allSettled([...this.running].map((vm) => vm.stop()));
    this.startLifetime = new AbortController();
    throwFirstFailure(stops);
    this.latestSetup = undefined;
    const host = this.selectHost();
    if (!("status" in host)) {
      throwFirstFailure(await Promise.allSettled([removeRecipeImages(host), removeProfileVolumes(host)]));
    }
    await this.installation.removeReceipt();
    await rm(this.runtimeDirectory, { recursive: true, force: true });
    return "status" in host ? host : this.installation.setup(host);
  }

  private async testVm(runtime: ContainerRuntime, image: string, signal: AbortSignal) {
    const host = this.selectHost();
    if ("status" in host) throw new Error(`Autopiloto setup: ${host.status}`);
    const vm = await this.startVm(host, {
      runtime, image, timeoutSeconds: TEST_TIMEOUT_SECONDS,
      options: { signal, memoryLimitMiB: TEST_MEMORY_MIB, allowsInternet: () => false },
    });
    try {
      await vm.captureTestFrame(TEST_SCREENSHOT_TIMEOUT_MS);
    } finally {
      await vm.stop();
    }
  }

  private async startVm(podman: LocalPodman, start: VmStart) {
    const { runtime, image, options, timeoutSeconds } = start;
    const owner = await getContainerOwner(this.dependencies.pid ?? process.pid, this.readProcessStart);
    options.signal.throwIfAborted();
    const launch: ContainerLaunch = {
      runtime, image, owner, timeoutSeconds, launchArguments: this.dependencies.launchArguments,
      name: createContainerName(), memoryLimitMiB: options.memoryLimitMiB,
    };
    const spawning = this.pendingLaunch.then(() => this.spawnVm(podman, launch, options));
    this.pendingLaunch = spawning.then(() => undefined, () => undefined);
    const vm = await spawning;
    await vm.waitForReady();
    return vm;
  }

  private async finishStoppingVms() {
    for (const vm of this.running) if (vm.isStopping) await vm.stop();
  }

  private async findRefusal(memoryLimitMiB: number) {
    if (!Number.isSafeInteger(memoryLimitMiB) || memoryLimitMiB <= 0)
      throw new Error("Invalid Autopiloto memory limit");
    if (!this.isLinux()) return;
    const memory = await this.readMemory();
    const reservedMiB = [...this.memoryReservations.values()].reduce((total, limitMiB) => total + limitMiB, 0);
    return findAutopilotMemoryRefusal({ ...memory, availableMiB: Math.max(0, memory.availableMiB - reservedMiB) }, memoryLimitMiB);
  }

  private async spawnVm(podman: LocalPodman, launch: ContainerLaunch, options: ScreenVmOptions) {
    options.signal.throwIfAborted();
    await this.finishStoppingVms();
    const profileVolume = options.loginProfileId === undefined
      ? undefined
      : await prepareProfileVolume(podman, options.loginProfileId);
    let refusal = await this.findRefusal(options.memoryLimitMiB);
    if (refusal && [...this.running].some((vm) => vm.isStopping)) {
      await this.finishStoppingVms();
      refusal = await this.findRefusal(options.memoryLimitMiB);
    }
    options.signal.throwIfAborted();
    if (refusal) throw new ScreenVmMemoryError(refusal);
    const vm = new AutopilotVm({
      podman,
      killProcess: this.dependencies.killProcess,
      connectTcp: this.dependencies.connectTcp,
      network: {
        allowsInternet: options.allowsInternet,
        isCodeBunPort: async (port) => await isCodeBunPeerPort(port) || (this.dependencies.isCodeBunPort?.(port) ?? false),
        resolveAddresses: this.dependencies.resolveAddresses,
        isHostAddress: this.dependencies.isHostAddress,
        lookupNat64: this.dependencies.lookupNat64,
      },
    }, { ...launch, profileVolume }, options.signal);
    this.running.add(vm);
    this.memoryReservations.set(vm, options.memoryLimitMiB);
    void vm.removed.then(() => {
      this.running.delete(vm);
      this.memoryReservations.delete(vm);
    });
    return vm;
  }
}
