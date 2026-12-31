import { killProcessGroup } from "../../../../../src/adapters/process/process";
import type { ComputerScreenshot } from "../../../../../src/domain/computer-control/types";
import type { GuestPage, GuestRequest } from "../../../contracts/autopilot-channel";
import type { OpenComputerHelper } from "../../computer-control/helper-process";
import { ComputerHelperFailure } from "../../computer-control/helper-process";
import type { ScreenVm, SecretFill } from "../screen-vm";
import { createImportArchive } from "./archive";
import { GuestChannel } from "./channel";
import type { ChannelStream } from "./channel-stream";
import { beforeDeadline } from "./deadline";
import { GuestControl } from "./guest-control";
import { AutopilotNetworkPolicy, type NetworkPolicyOptions } from "./network-policy";
import { removeAutopilotContainer, type ContainerLaunch, type LocalPodman, type VmProcess } from "./podman";
import { AutopilotTcp, type ConnectTcp } from "./tcp";

const READY_TIMEOUT_MS = 45_000;
const SHUTDOWN_TIMEOUT_MS = 3000;
const PODMAN_EXIT_GRACE_MS = 1000;
const STDOUT_DRAIN_TIMEOUT_MS = 100;
const PODMAN_KILL_TIMEOUT_MS = 2000;
const STREAM_TIMEOUT_MS = 120_000;
const MAX_EXPORT_BYTES = 100_000_000;
const MAX_DIAGNOSTIC_BYTES = 4096;
const PROJECT_DIRECTORY = "/home/agent/project";

type SessionDependencies = {
  podman: LocalPodman;
  network: NetworkPolicyOptions;
  connectTcp?: ConnectTcp;
  killProcess?: typeof killProcessGroup;
};

export class VmBootFailure extends Error {}

export class AutopilotVm implements ScreenVm {
  private readonly ending = new AbortController();
  private readonly removal = Promise.withResolvers<void>();
  private readonly control: GuestControl;
  private readonly channel: GuestChannel;
  private readonly network: AutopilotNetworkPolicy;
  private readonly child: VmProcess;
  private readonly helperClosers = new Set<(failure?: Error) => void>();
  private pendingStop?: Promise<void>;
  private didExit = false;
  private stdoutDrainTimer?: ReturnType<typeof setTimeout>;
  private diagnostics = Buffer.alloc(0);

  constructor(
    private readonly dependencies: SessionDependencies,
    private readonly launch: ContainerLaunch,
    private readonly signal: AbortSignal,
  ) {
    this.network = new AutopilotNetworkPolicy(dependencies.network);
    const tcp = new AutopilotTcp(this.network, dependencies.connectTcp);
    this.child = dependencies.podman.spawn(launch);
    this.control = new GuestControl({
      sendControl: (message) => this.channel.sendControl(message),
      close: (failure) => this.channel.close(failure),
    });
    this.channel = new GuestChannel({
      input: this.child.stdout,
      write: (bytes) => this.writeFrame(bytes),
      receiveControl: (text) => this.control.receive(text),
      openTcp: (stream, target) => tcp.openTcp(stream, target),
      didClose: (failure) => this.close(failure),
    });
    void this.collectDiagnostics();
    void this.child.exited.then(() => this.markExited(), () => this.markExited());
    signal.addEventListener("abort", this.stopOnAbort, { once: true });
    if (signal.aborted) this.stopOnAbort();
  }

  get ended() { return this.ending.signal; }

  get isStopping() { return this.pendingStop !== undefined || this.ended.aborted; }

  get removed() { return this.removal.promise; }

  async waitForReady() {
    try {
      await beforeDeadline(this.control.ready, READY_TIMEOUT_MS, "Autopiloto guest did not become ready", this.signal);
      this.ended.throwIfAborted();
      if (this.didExit) throw new Error("Autopiloto VM exited");
      this.signal.throwIfAborted();
    } catch (error) {
      await this.stop().catch(() => undefined);
      this.signal.throwIfAborted();
      const failure = error instanceof Error ? error.message : String(error);
      throw new VmBootFailure(this.diagnostics.toString().trim() || failure);
    }
  }

  readonly openHelper: OpenComputerHelper = (onEvent) => {
    const closed = new AbortController();
    if (this.ended.aborted) closed.abort(new ComputerHelperFailure("closed"));
    const closeHelper = (failure?: Error) => {
      if (closed.signal.aborted) return;
      closed.abort(new ComputerHelperFailure("closed", failure?.message));
      this.helperClosers.delete(closeHelper);
      onEvent({ event: "closed" });
    };
    if (!closed.signal.aborted) this.helperClosers.add(closeHelper);
    return {
      request: async (request) => {
        closed.signal.throwIfAborted();
        return this.control.requestHelper(request, closed.signal);
      },
      kill: () => closeHelper(),
    };
  };

  captureTestFrame(timeoutMs: number) {
    return this.control.request({ command: "screenshot", screen: 0 }, timeoutMs);
  }

  watch(showFrame: (frame: ComputerScreenshot) => void) {
    return this.control.watch(showFrame);
  }

  async openPage(url: string): Promise<GuestPage> {
    await this.network.allowPage(url);
    return this.control.request({ command: "open", url });
  }

  readPage() {
    return this.control.request({ command: "page" });
  }

  run(command: Omit<Extract<GuestRequest, { command: "run" }>, "command">) {
    return this.control.request({ ...command, command: "run" });
  }

  async importFiles(files: Record<string, string>) {
    const archive = createImportArchive(files);
    const stream = this.channel.openStream({ target: "import" });
    await this.finishStream(stream, async () => {
      await stream.write(archive);
      await stream.end();
      for await (const chunk of stream.read()) {
        if (chunk.length) throw new Error("Unexpected Autopiloto import reply");
      }
    });
    return { directory: PROJECT_DIRECTORY };
  }

  async exportFile(path: string) {
    const stream = this.channel.openStream({ target: "export", path });
    return this.finishStream(stream, async () => {
      await stream.end();
      const chunks: Uint8Array[] = [];
      let length = 0;
      for await (const chunk of stream.read()) {
        length += chunk.length;
        if (length > MAX_EXPORT_BYTES) throw new Error("Autopiloto export is too large");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, length);
    });
  }

  async inspectField(field: Pick<SecretFill, "origin" | "selector">) {
    await this.control.request({ ...field, command: "inspectField" });
  }

  async fillSecret(fill: SecretFill) {
    await this.control.request({ ...fill, command: "fillSecret" });
  }

  stop() {
    return this.pendingStop ??= Promise.resolve()
      .then(() => this.stopContainer())
      .then(this.removal.resolve, (error) => {
        this.pendingStop = undefined;
        throw error;
      });
  }

  private readonly stopOnAbort = () => { void this.stop().catch(() => undefined); };

  private close(failure: Error) {
    clearTimeout(this.stdoutDrainTimer);
    this.control.close(failure);
    this.ending.abort(failure);
    for (const closeHelper of this.helperClosers) {
      try { closeHelper(failure); } catch { continue; }
    }
    void this.stop().catch(() => undefined);
  }

  private markExited() {
    this.didExit = true;
    if (!this.ended.aborted) {
      this.stdoutDrainTimer = setTimeout(() => {
        this.channel.close(new Error("Autopiloto VM exited"));
      }, STDOUT_DRAIN_TIMEOUT_MS);
    }
  }

  private async writeFrame(bytes: Uint8Array) {
    const written = await this.child.stdin.write(bytes);
    if (written !== bytes.length) throw new Error("Could not write Autopiloto frame");
    await this.child.stdin.flush();
  }

  private async finishStream<Outcome>(stream: ChannelStream, exchange: () => Promise<Outcome>) {
    try {
      return await beforeDeadline(exchange(), STREAM_TIMEOUT_MS, "Autopiloto file transfer timed out");
    } catch (failure) {
      void stream.fail("Autopiloto file transfer failed").catch(() => undefined);
      throw failure;
    }
  }

  private async stopContainer() {
    const { podman, killProcess = killProcessGroup } = this.dependencies;
    await this.requestProfileShutdown();
    this.channel.close(new Error("Autopiloto VM stopped"));
    this.signal.removeEventListener("abort", this.stopOnAbort);
    void Promise.resolve().then(() => this.child.stdin.end()).catch(() => undefined);
    await podman.execute(["kill", "--signal", "KILL", this.launch.name], { timeoutMs: PODMAN_KILL_TIMEOUT_MS })
      .catch(() => undefined);
    if (!this.didExit)
      await beforeDeadline(this.child.exited, PODMAN_EXIT_GRACE_MS, "Podman run did not exit").catch(() => undefined);
    if (!this.didExit) {
      try { killProcess(this.child.pid); } catch {}
    }
    await removeAutopilotContainer(podman, this.launch.name);
  }

  private async requestProfileShutdown() {
    if (!this.launch.profileVolume || !this.control.canRequest || this.didExit) return;
    await Promise.race([
      this.control.request({ command: "shutdown" }, SHUTDOWN_TIMEOUT_MS),
      this.child.exited,
    ]).catch(() => undefined);
  }

  private async collectDiagnostics() {
    const reader = this.child.stderr.getReader();
    try {
      for (;;) {
        const { value: bytes, done } = await reader.read();
        if (done) return;
        this.diagnostics = Buffer.concat([this.diagnostics, bytes]).subarray(-MAX_DIAGNOSTIC_BYTES);
      }
    } catch {} finally {
      reader.releaseLock();
    }
  }
}
