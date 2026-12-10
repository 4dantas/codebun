import { CODEBUN_VERSION } from "../../../src/domain/version";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { errorMessage, type EngineId } from "../../../src/domain/types";
import {
  availableUpdates,
  updateEngines,
  updateSources,
} from "../../../src/adapters/updates/updates";
import { nameProcess, namedTool } from "../../../src/adapters/process/process-name";
import { stateDirectory } from "../../../src/adapters/storage/store";
import { activate, activationAddress, buildChannel } from "./sessions/activation";
import {
  createNativeWindow,
  type NativeInterface,
  type NativeWindowPorts,
} from "./windows/native-window";
import { launchIntent, newWindowIntent, type WindowIntent } from "./windows/window";
import { WindowManager, type ManagedWindow } from "./windows/window-manager";

export interface NativeApp {
  open(intent: WindowIntent): Promise<ManagedWindow>;
  requestQuit(): void;
  forceQuit(): void;
}

type CreateNativeWindow = (
  intent: WindowIntent,
  ports: NativeWindowPorts,
  closed: (id: number) => void,
) => Promise<ManagedWindow>;

export function startNative(options: {
  exit: (code: number) => void;
  stopActivation?: () => Promise<void>;
  create?: CreateNativeWindow;
  ui?: NativeInterface;
  ports?: Partial<NativeWindowPorts>;
  notify?: () => void;
}): NativeApp {
  const report = (error: unknown) =>
    console.error(`[native] ${errorMessage(error)}`);
  let hasInterfaceStartupFailure = false;
  const nativeInterface: NativeInterface = {
    ...(options.ui ?? defaultInterface()),
    failed: () => {
      if (!hasInterfaceStartupFailure) (options.notify ?? notifyStartFailure)();
      hasInterfaceStartupFailure = true;
    },
  };
  const createWindow: CreateNativeWindow =
    options.create ??
    ((intent, ports, onClosed) =>
      createNativeWindow(intent, ports, onClosed, nativeInterface));
  const ports = nativeWindowPorts(async (path) => {
    await manager.open(newWindowIntent(path));
  }, options.ports);
  const manager = new WindowManager(
    (intent, onClosed) => createWindow(intent, ports, onClosed),
    (exitCode) =>
      options.exit(exitCode || (hasInterfaceStartupFailure ? 1 : 0)),
    report,
    options.stopActivation,
  );
  return {
    open: (intent) => manager.open(intent),
    requestQuit: () => manager.requestQuit(),
    forceQuit: () => manager.forceQuit(),
  };
}

function nativeWindowPorts(
  newWindow: NativeWindowPorts["newWindow"],
  overrides: Partial<NativeWindowPorts> | undefined,
): NativeWindowPorts {
  const sourcesForEngines = (engines: EngineId[]) =>
    updateSources.filter((source) => engines.includes(source.engine));
  const bridgeBundle = join(import.meta.dir, "bridge.js");
  const bundledAssets = join(import.meta.dir, "../remote");
  return {
    version: CODEBUN_VERSION,
    updates: Bun.env.CODEBUN_NO_UPDATE
      ? undefined
      : {
          available: (engines) => availableUpdates(sourcesForEngines(engines)),
          install: (engines, reportProgress) =>
            updateEngines(reportProgress, sourcesForEngines(engines)),
        },
    remoteAssets: existsSync(join(bundledAssets, "remote.html"))
      ? bundledAssets
      : join(import.meta.dir, "../../dist"),
    invocation: {
      command: namedTool("codebun-mcp", [process.execPath]).cmd[0]!,
      args: [
        existsSync(bridgeBundle)
          ? bridgeBundle
          : join(import.meta.dir, "bridge.ts"),
      ],
    },
    newWindow,
    ...overrides,
  };
}

export function notifyStartFailure(
  env: NodeJS.ProcessEnv = process.env,
  which = (name: string) => Bun.which(name),
) {
  const text = /^pt/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || "")
    ? "A interface nativa não iniciou. Rode codebun num terminal para ver o erro."
    : "The native interface did not start. Run codebun in a terminal to see the error.";
  console.error(`[native] ${text}`);
  const notifySend = which("notify-send");
  const zenity = which("zenity");
  const notificationCommand = notifySend
    ? [
        notifySend,
        "--app-name=CodeBun",
        "--icon=codebun",
        "--urgency=critical",
        "--",
        "CodeBun",
        text,
      ]
    : zenity && [zenity, "--error", "--title=CodeBun", `--text=${text}`];
  if (notificationCommand)
    Bun.spawn(notificationCommand, {
      stdio: ["ignore", "ignore", "ignore"],
    }).unref();
}

export function defaultInterface(
  env: NodeJS.ProcessEnv = process.env,
  hostDir = import.meta.dir,
): NativeInterface {
  const installedDirectory = join(hostDir, "../native");
  const buildOutput = join(import.meta.dir, "../../native/.out");
  const releaseBinary = join(buildOutput, "codebun-ui-release");
  const binary =
    env.CODEBUN_UI_BIN ??
    [
      join(installedDirectory, "codebun-ui"),
      releaseBinary,
      join(buildOutput, "codebun-ui"),
    ].find((path) => existsSync(path)) ??
    releaseBinary;
  const assets =
    env.CODEBUN_UI_ASSETS ??
    (existsSync(join(installedDirectory, "assets"))
      ? join(installedDirectory, "assets")
      : undefined);
  return { command: [binary], env: { CODEBUN_UI_ASSETS: assets } };
}

export async function launchNative(
  argv = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  start: (stopActivation: () => Promise<void>) => NativeApp = (
    stopActivation,
  ) => startNative({ exit: (code) => process.exit(code), stopActivation }),
  address = () =>
    activationAddress(
      stateDirectory(),
      buildChannel(resolve(import.meta.dir, "../..")),
      env,
      process.getuid!(),
    ),
): Promise<"forwarded" | NativeApp> {
  const initialIntent = launchIntent(argv, env);
  const appReady = Promise.withResolvers<NativeApp>();
  void appReady.promise.catch(() => {});
  const activation =
    process.platform === "linux"
      ? await activate(
          address(),
          process.getuid!(),
          initialIntent,
          async (intent) => (await appReady.promise).open(intent),
        )
      : undefined;
  if (activation?.forwarded) return "forwarded";
  const stopActivation = activation?.stop ?? (async () => {});
  let app: NativeApp;
  try {
    app = start(stopActivation);
  } catch (error) {
    appReady.reject(error);
    await stopActivation();
    throw error;
  }
  const firstWindow = app.open(initialIntent);
  appReady.resolve(app);
  await firstWindow;
  return app;
}

if (import.meta.main) {
  await nameProcess("codebun-host");
  try {
    const app = await launchNative();
    if (app === "forwarded") process.exit(0);
    process.once("SIGTERM", () => app.forceQuit());
    process.once("SIGINT", () => app.forceQuit());
  } catch (error) {
    console.error(errorMessage(error));
    process.exit(1);
  }
}
