import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  EnvironmentContext,
  EnvironmentLoginRequest,
  LocalExecutorReport,
} from "../../contracts/local-executor";
import type { SshDestination } from "../machines/ssh-password";
import { MachineChannel, prepareSshCommand } from "../machines/channel";
import { selectedMachine } from "../machines/executor";
import type { DesktopSession } from "../ports/session-port";
import type { TerminalPort } from "../ports/host-ports";
import { terminalScope } from "../sessions/machine-workspace";
import {
  accountVolume,
  loginContainer,
  prepareAccountLogin,
  type AccountLogin,
} from "./account-container";
import { supportedImageEngines } from "./agent-images";
import {
  checkContext,
  commitConfiguration,
  localSetupContext,
  readUnchangedConfig,
} from "./local-executor";
import { CONFIG_FILE, validateExecutorConfig } from "./podman";
import { loginTerminal } from "./podman-platform";
import {
  configurationRoot,
  executionPolicy,
  localExecutorLimits,
  resolveVirtualDirectory,
} from "./preferences";
import type { ExecutionJob } from "./job";

const PROVISION_TIMEOUT_MS = 90_000;
const LOGIN_TIMEOUT_MS = 30 * 60_000;

async function remoteLogin(
  address: SshDestination,
  login: AccountLogin,
  signal: AbortSignal,
) {
  const channel = await MachineChannel.open(address, signal);
  try {
    const response = await channel.request(
      { action: "login", login },
      PROVISION_TIMEOUT_MS,
      signal,
    );
    const { platform } = z
      .object({ ready: z.literal(true), platform: z.enum(["linux", "darwin"]) })
      .parse(response);
    const target =
      platform === "darwin"
        ? 'PODMAN_CONNECTIONS_CONF="$HOME/.config/codebun/podman-connections.json" podman --connection codebun'
        : "podman --remote=false";
    const start =
      'export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/opt/podman/bin"; ' +
      `${target} start --attach --interactive --sig-proxy=false --detach-keys= ${loginContainer(login)}`;
    const { parameters, askpass } = await prepareSshCommand(address, start);
    return {
      command: ["ssh", ...parameters],
      ...(askpass && { environment: { ...process.env, ...askpass.environment } }),
      async close(keep: boolean) {
        askpass?.close();
        try {
          await channel.request({ keep }, PROVISION_TIMEOUT_MS);
        } finally {
          if (!keep) channel.close();
        }
      },
      async retirePrevious() {
        try {
          await channel
            .request({ retire: true }, PROVISION_TIMEOUT_MS)
            .catch(() => undefined);
        } finally {
          channel.close();
        }
      },
      async discardCreated() {
        try {
          await channel
            .request({ discard: true }, PROVISION_TIMEOUT_MS)
            .catch(() => undefined);
        } finally {
          channel.close();
        }
      },
    };
  } catch (failure) {
    channel.close();
    throw failure;
  }
}

async function startLogin(login: AccountLogin, address?: SshDestination) {
  const signal = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
  if (address) return remoteLogin(address, login, signal);
  const terminal = loginTerminal(loginContainer(login));
  const session = await prepareAccountLogin(login, signal);
  return { ...terminal, ...session };
}

interface LoginDestination {
  directory: string;
  address?: SshDestination;
  currentContext: () => EnvironmentContext;
  limits: Pick<ExecutionJob["limits"], "cpu" | "memoryMiB" | "diskGiB">;
  workspaceId: string;
}

export function loginEnvironment(
  core: DesktopSession,
  terminals: TerminalPort,
  request: EnvironmentLoginRequest,
) {
  const { target } = request.context;
  const virtualDirectory = target ? resolveVirtualDirectory(target) : undefined;
  const allowInactive = request.context.localSetupFor !== undefined;
  const machine =
    target && !virtualDirectory
      ? selectedMachine(core, target, allowInactive)
      : undefined;
  const currentContext =
    machine?.currentContext ?? (() => localSetupContext(core, request.context));
  return connectEnvironmentAccount(
    {
      directory: virtualDirectory ?? machine?.directory ?? configurationRoot,
      address: machine?.address,
      currentContext,
      limits: machine ? executionPolicy(core) : localExecutorLimits(core),
      workspaceId: terminalScope(core.conversation.workspace),
    },
    terminals,
    request,
  );
}

interface LoginPreparation {
  command: string[];
  close: (keep: boolean) => Promise<void>;
  retirePrevious?: () => Promise<void>;
  discardCreated?: () => Promise<void>;
}

export async function connectEnvironmentAccount(
  destination: LoginDestination,
  terminals: Pick<TerminalPort, "open">,
  request: EnvironmentLoginRequest,
  prepare: (
    login: AccountLogin,
    address?: SshDestination,
  ) => Promise<LoginPreparation> = startLogin,
): Promise<LocalExecutorReport> {
  const { context, engine, revision } = request;
  const { directory, currentContext, limits, workspaceId } = destination;
  const verify = () => checkContext(currentContext(), context);
  verify();
  if (!context.internet || !context.credentials)
    return { status: "permissions" };
  const config = await readUnchangedConfig(directory, revision);
  if (
    !supportedImageEngines.includes(engine) ||
    !config.accounts ||
    !config.managed?.includes(engine)
  )
    return { status: "changed" };
  const { cpu, memoryMiB, diskGiB } = limits;
  const login = {
    loginId: randomUUID(),
    engine,
    previousVolume: config.accounts[engine],
    image: config.images[engine],
    runtime: config.runtime,
    limits: {
      cpu,
      memoryMiB,
      diskGiB,
      internet: true,
      credentials: true,
      lan: false,
    },
  };
  const { close, retirePrevious, discardCreated, ...terminal } = await prepare(
    login,
    destination.address,
  );
  let isKept = false;
  let isCommitted = false;
  try {
    verify();
    const { exited } = terminals.open({
      ...terminal,
      cwd: directory,
      kind: "login",
      title: `${engine} · Podman`,
      workspaceId,
    });
    if ((await exited) !== 0) return { status: "loginFailed" };
    verify();
    try {
      await close(true);
      isKept = true;
    } catch {
      return { status: "loginFailed" };
    }
    const updated = {
      ...config,
      accounts: { ...config.accounts, [engine]: accountVolume(login) },
    };
    await commitConfiguration(
      directory,
      validateExecutorConfig(updated, CONFIG_FILE),
      revision,
      verify,
    );
    isCommitted = true;
    await retirePrevious?.().catch(() => undefined);
    return { status: "ready" };
  } finally {
    if (!isKept) await close(false).catch(() => undefined);
    else if (!isCommitted)
      await (discardCreated ? discardCreated() : close(false)).catch(
        () => undefined,
      );
  }
}
