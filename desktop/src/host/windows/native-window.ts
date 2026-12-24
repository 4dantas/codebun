import { homedir } from "node:os";
import { agentManifests } from "../../../../src/adapters/engines/manifest";
import { slashCommandCatalog } from "../../../../src/presentation/commands/slash-commands";
import type { Events } from "../../contracts/protocol";
import { errorMessage } from "../../../../src/domain/types";
import { themes } from "../../contracts/themes";
import { clearLegacyAnalyticsConsent, type DesktopAnalytics } from "../services/desktop-analytics";
import { Host } from "../host";
import type { HostOptions } from "../ports/host-ports";
import { nativeLink, readLines } from "./native-link";
import { sendNotification } from "./notifications";
import type { WindowIntent } from "./window";
import type { ManagedWindow } from "./window-manager";

export type NativeWindowPorts = Pick<
  HostOptions,
  "invocation" | "version" | "updates" | "appUpdates" | "publicModels" | "remoteAssets" | "newWindow"
> & { analytics?: DesktopAnalytics };

export interface NativeInterface {
  command: string[];
  env?: Record<string, string | undefined>;
  host?: Partial<HostOptions>;
  restarts?: number;
  failed?: () => void;
}

export const nativeFrameKey = "window:frame:native";

let lastWindowId = 0;
const restartWindowMs = 60_000;
const defaultRestartLimit = 3;

type NativeInterfaceProcess = ReturnType<
  typeof Bun.spawn<"pipe", "pipe", "inherit">
>;
type NativeWindowReport = NonNullable<HostOptions["reportError"]>;
type EmitNativeEvent = (name: string, payload: unknown) => void;

export async function createNativeWindow(
  intent: WindowIntent,
  ports: NativeWindowPorts,
  onClosed: (id: number) => void,
  nativeInterface: NativeInterface,
): Promise<ManagedWindow & { pid(): number | undefined }> {
  const window = new NativeWindow(
    intent,
    ports,
    (windowId) => onClosed(windowId),
    nativeInterface,
  );
  return window.start();
}

class NativeWindow {
  private readonly windowId = ++lastWindowId;
  private readonly lifetime = new AbortController();
  private readonly filePicker = createNativeFilePicker(
    () => !!this.link,
    (event, payload) => this.emit(event, payload),
    this.lifetime.signal,
  );
  private readonly recentCrashes: number[] = [];
  private readonly host: Host;
  private readonly analytics?: DesktopAnalytics;
  private isDisposed = false;
  private isClosing = false;
  private interfaceProcess?: NativeInterfaceProcess;
  private link?: ReturnType<typeof nativeLink>;

  constructor(
    intent: WindowIntent,
    { analytics, ...ports }: NativeWindowPorts,
    private readonly notifyClosed: (id: number) => void,
    private readonly nativeInterface: NativeInterface,
  ) {
    this.analytics = analytics;
    this.host = new Host({
      ...ports,
      welcome: intent.welcome,
      workspace: intent.workspace,
      resume: intent.resume,
      launchDirectory: intent.launchDirectory,
      reportError: this.report,
      emit: (event, payload) => this.emit(event, payload),
      pickFolder: async () => (await this.filePicker.pick(true))[0],
      pickFiles: () => this.filePicker.pick(false),
      window: (action) => {
        if (action === "close") this.isClosing = true;
        this.emit("$window", action);
      },
      openExternal: openExternalUrl,
      notifications: {
        publish: (notification) =>
          void sendNotification(notification, {
            activate: () => this.emit("$activateWindow", null),
            signal: this.lifetime.signal,
          }),
      },
      ...nativeInterface.host,
    });
  }

  async start() {
    try {
      await this.host.start();
      void this.runInterface().catch((error) => {
        this.report("interface", error);
        this.nativeInterface.failed?.();
        this.notifyClosed(this.windowId);
      });
    } catch (error) {
      await this.dispose().catch((failure) =>
        this.report("dispose failed window", failure),
      );
      throw error;
    }
    return {
      id: this.windowId,
      pid: () => this.interfaceProcess?.pid,
      blocksAppUpdate: () => this.host.blocksAppUpdate(),
      requestClose: () => this.requestClose(),
      dispose: () => this.dispose(),
    };
  }

  private report: NativeWindowReport = (operation, error, sessionId) =>
    console.error(
      `[native window ${this.windowId}${sessionId ? ` session ${sessionId}` : ""}] ${operation}: ${errorMessage(error)}`,
    );

  private emit(event: string, payload: unknown) {
    this.link?.emit(event, payload);
  }

  private readonly windowHandlers: NativeWindowHandlers = {
    $claimOpeningPrompt: () => this.analytics?.claimPrompt(this.windowId) ?? false,
    $countOpening: (consent) => {
      void this.analytics?.countOpening(this.windowId, consent);
    },
    $resyncTranscript: () => this.host.resyncTranscript(),
    $saveWindowFrame: (input) => saveNativeFrame(this.host, input),
    $setWindowFocused: (input) =>
      this.host.setFocused(
        (input as { focused?: unknown } | null)?.focused === true,
      ),
    $completePathPicker: this.filePicker.receiveSelection,
  };

  private async runInterface(): Promise<void> {
    const framePreference =
      this.host.core.store.preference(nativeFrameKey) ?? undefined;
    const runningInterface = Bun.spawn(this.nativeInterface.command, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      env: {
        ...process.env,
        ...(process.platform === "win32" && !process.env.HOME && { HOME: homedir() }),
        ...this.nativeInterface.env,
        CODEBUN_UI_FRAME: framePreference,
      },
    });
    this.interfaceProcess = runningInterface;
    this.link = connectNativeLink(runningInterface, this.report, {
      ...(this.host.handlers as unknown as NativeWindowHandlers),
      ...this.windowHandlers,
    });
    clearLegacyAnalyticsConsent(this.host.core.store);
    this.link.emit("themes", themes);
    const commands: Events["slashCommands"] = slashCommandCatalog(
      Object.values(agentManifests).map((manifest) => manifest.id),
    );
    this.link.emit("slashCommands", commands);
    await Promise.all([
      readLines(runningInterface.stdout, (line) => this.link?.receive(line)),
      runningInterface.exited,
    ]);
    this.link = undefined;
    this.interfaceProcess = undefined;
    this.filePicker.cancelPending();
    if (this.isDisposed) return;
    return this.onInterfaceExit(runningInterface);
  }

  private onInterfaceExit(runningInterface: NativeInterfaceProcess) {
    const exitedAt = Date.now();
    const hasCrashed =
      runningInterface.signalCode !== null || runningInterface.exitCode !== 0;
    while (
      this.recentCrashes.length &&
      this.recentCrashes[0]! < exitedAt - restartWindowMs
    )
      this.recentCrashes.shift();
    if (
      hasCrashed &&
      !this.isClosing &&
      this.recentCrashes.push(exitedAt) <=
        (this.nativeInterface.restarts ?? defaultRestartLimit)
    ) {
      this.report(
        "interface",
        `exited (${runningInterface.signalCode ?? runningInterface.exitCode}); starting it again`,
      );
      return this.runInterface();
    }
    if (hasCrashed && !this.isClosing) this.nativeInterface.failed?.();
    this.notifyClosed(this.windowId);
  }

  private requestClose() {
    if (this.isDisposed) return;
    if (this.host.closeRequest()) {
      this.isClosing = true;
      this.emit("$window", "close");
    }
  }

  private async dispose() {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.lifetime.abort();
    this.filePicker.cancelPending();
    this.interfaceProcess?.kill();
    await this.host.shutdown();
  }
}

type NativeWindowHandlers = Record<string, (input: unknown) => unknown>;

function connectNativeLink(
  runningInterface: NativeInterfaceProcess,
  report: NativeWindowReport,
  handlers: NativeWindowHandlers,
) {
  let hasClosedPipe = false;
  const reportWriteError = (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "EPIPE") hasClosedPipe = true;
    else report("write to interface", error);
  };
  return nativeLink(
    handlers,
    (line) => {
      if (hasClosedPipe) return;
      try {
        void Promise.resolve(runningInterface.stdin.write(line)).catch(
          reportWriteError,
        );
        void Promise.resolve(runningInterface.stdin.flush()).catch(
          reportWriteError,
        );
      } catch (error) {
        reportWriteError(error);
      }
    },
    report,
  );
}

const urlOpeners: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "/usr/bin/open",
  win32: "explorer.exe",
};

function openExternalUrl(url: string) {
  const opener = Bun.which(urlOpeners[process.platform] ?? "xdg-open");
  if (!opener) return false;
  Bun.spawn([opener, url], {
    stdio: ["ignore", "ignore", "ignore"],
  }).unref();
}

function saveNativeFrame(host: Host, input: unknown) {
  const frame = input as Record<string, unknown> | null;
  const hasValidGeometry =
    frame &&
    ["x", "y", "width", "height"].every((key) => Number.isFinite(frame[key]));
  if (hasValidGeometry)
    host.core.store.setPreference(
      nativeFrameKey,
      JSON.stringify({
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
        maximized: frame.maximized === true,
      }),
    );
}

function createNativeFilePicker(
  isConnected: () => boolean,
  emit: EmitNativeEvent,
  signal: AbortSignal,
) {
  const pendingPicks = new Map<
    number,
    { resolve(paths: string[]): void; reject(error: Error): void }
  >();
  let lastPickId = 0;
  const pick = (selectDirectory: boolean) =>
    new Promise<string[]>((resolve, reject) => {
      if (!isConnected()) return resolve([]);
      const pickId = ++lastPickId;
      pendingPicks.set(pickId, { resolve, reject });
      emit("$pickPaths", {
        pickId,
        directory: selectDirectory,
        multiple: !selectDirectory,
      });
    }).catch((error) => pickWithZenity(selectDirectory, signal, error));
  const cancelPending = () => {
    for (const pendingPick of pendingPicks.values()) pendingPick.resolve([]);
    pendingPicks.clear();
  };

  const receiveSelection = (input: unknown) => {
    const {
      pickId,
      paths,
      error,
    } = (input ?? {}) as { pickId?: number; paths?: unknown; error?: unknown };
    const pendingPick = pendingPicks.get(pickId!);
    pendingPicks.delete(pickId!);
    if (typeof error === "string") pendingPick?.reject(new Error(error));
    else
      pendingPick?.resolve(
        Array.isArray(paths)
          ? paths.filter((path): path is string => typeof path === "string")
          : [],
      );
  };
  return { pick, cancelPending, receiveSelection };
}

async function pickWithZenity(
  selectDirectory: boolean,
  signal: AbortSignal,
  pickerError: unknown,
) {
  const zenity = Bun.which("zenity");
  if (!zenity) throw pickerError;
  const dialog = Bun.spawn(
    [
      zenity,
      "--file-selection",
      ...(selectDirectory ? ["--directory"] : ["--multiple", "--separator=\n"]),
    ],
    {
      stdout: "pipe",
      stderr: "ignore",
      signal,
    },
  );
  const selectedPaths = await new Response(dialog.stdout).text();
  return (await dialog.exited) === 0
    ? selectedPaths.split("\n").filter(Boolean)
    : [];
}
