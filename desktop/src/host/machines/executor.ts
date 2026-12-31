import { destinationAddress, type SshDestination } from "./ssh-password";
import { dispatchSshOperation } from "./ssh-operation";
import { MachineFailure, requestMachine } from "./channel";
import { unreachableMachine } from "./failure";
import { z } from "zod";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import type {
  AutomaticExecutorRequest,
  EnvironmentContext,
  EnvironmentSetupRequest,
  LocalExecutorReport,
} from "../../contracts/local-executor";
import {
  backUpInvalidExecutor,
  prepareLocalExecutor,
  type ExecutorServices,
} from "../execution/automatic-executor";
import {
  inspectEnvironment,
  installEnvironment,
} from "../execution/environment";
import {
  currentImageTag,
  supportedImageEngines,
} from "../execution/agent-images";
import { credentialVault } from "../execution/executor-credentials";
import { executionPolicy, machineDirectory } from "../execution/preferences";
import {
  checkContext,
  environmentContext,
  installationContext,
} from "../execution/local-executor";
import type { ReportStage } from "../execution/installations";
import { ExecutorSetupError, readExecutorConfig } from "../execution/podman";
import type { ExecutionJob } from "../execution/job";
import { savedSshDestination } from "./profiles";
import { probeSsh } from "./probe";

interface SshMachine {
  directory: string;
  target: string;
  address: SshDestination;
}

function isSameDestination(current: SshDestination, expected: SshDestination) {
  if (typeof current !== typeof expected) return false;
  const usesSamePassword =
    typeof current === "string" || typeof expected === "string" ||
    !!current.readPassword === !!expected.readPassword;
  return usesSamePassword && destinationAddress(current) === destinationAddress(expected);
}

export function selectedMachine(
  core: DesktopSession,
  target: string,
  allowInactive = false,
) {
  const directory = machineDirectory(target);
  const address = savedSshDestination(directory);
  if (!address) throw new Error("Missing SSH connection");
  const requireSameAddress = () => {
    const current = savedSshDestination(directory);
    if (!current || !isSameDestination(current, address))
      throw new Error(t("execution.targetChanged"));
  };
  const currentContext = () => {
    requireSameAddress();
    return environmentContext(core, target, allowInactive);
  };
  return {
    requireSameAddress,
    address,
    directory,
    target,
    currentContext,
    context: currentContext(),
  };
}

function machineVault(target: string) {
  return credentialVault("codebun.isolated-execution." + target);
}

function connectionReport(failure: unknown) {
  return {
    status: "connection" as const,
    reason: failure instanceof MachineFailure ? failure.status : "offline",
  };
}

export async function inspectSshExecutor(
  core: DesktopSession,
  target: string,
  allowInactive = false,
): Promise<LocalExecutorReport> {
  const machine = selectedMachine(core, target, allowInactive);
  return inspectEnvironment(
    executionPolicy(core),
    machine.directory,
    remoteServices(machine, "probe"),
  ).catch(connectionReport);
}

export async function resetSshExecutor(
  core: DesktopSession,
  expected: EnvironmentContext,
) {
  const machine = selectedMachine(
    core,
    expected.target!,
    expected.localSetupFor !== undefined,
  );
  await backUpInvalidExecutor(
    machine.currentContext,
    expected,
    machine.directory,
  );
  return inspectSshExecutor(
    core,
    machine.target,
    expected.localSetupFor !== undefined,
  );
}

export async function installSshEnvironment(
  core: DesktopSession,
  request: EnvironmentSetupRequest,
  reportStage?: ReportStage,
) {
  const machine = selectedMachine(
    core,
    request.context.target!,
    request.context.localSetupFor !== undefined,
  );
  checkContext(machine.context, request.context);
  const permittedContext = installationContext(
    core.store.path,
    request.context,
  );
  return installEnvironment(
    {
      currentContext: () => {
        machine.requireSameAddress();
        return permittedContext();
      },
      reportStage,
      request,
      limits: executionPolicy(core),
    },
    machine.directory,
    remoteServices(machine),
  ).catch((failure) => {
    if (failure instanceof MachineFailure) return connectionReport(failure);
    throw failure;
  });
}

interface ProbedResources {
  prepared?: Awaited<ReturnType<typeof probeSsh>>;
  asked: { images: string[]; volumes: string[] };
}

async function configuredResources(directory: string) {
  const config = await readExecutorConfig(directory).catch(() => undefined);
  const managed = supportedImageEngines.filter((engine) =>
    config?.managed?.includes(engine),
  );
  return {
    images: [
      ...new Set([
        ...Object.values(config?.images ?? {}),
        ...(managed.length ? [currentImageTag(managed)] : []),
      ]),
    ],
    volumes: [...new Set(Object.values(config?.accounts ?? {}))],
  };
}

async function hasRemoteAccount(address: SshDestination, probed: ProbedResources, name: string) {
  const { prepared, asked } = probed;
  return prepared?.volumes && asked.volumes.includes(name)
    ? prepared.volumes.includes(name)
    : (await probeSsh(address, "probe", { volume: name })).hasAccount;
}

async function hasRemoteImage(address: SshDestination, probed: ProbedResources, name: string) {
  const { prepared, asked } = probed;
  return prepared?.images && asked.images.includes(name)
    ? prepared.images.includes(name)
    : (await probeSsh(address, "probe", { image: name })).hasImage;
}

async function queryRemoteRuntime(
  address: SshDestination,
  probed: ProbedResources,
  [command, option, name]: string[],
) {
  if (command === "--runtime" && probed.prepared)
    return [
      String(probed.prepared.runtimes.some((runtime) => runtime === option)),
    ];
  if (option !== "exists" || !name) return;
  if (command === "volume")
    return (await hasRemoteAccount(address, probed, name)) ? [] : undefined;
  if (command === "image")
    return (await hasRemoteImage(address, probed, name)) ? [] : undefined;
}

export function remoteServices(
  machine: SshMachine,
  action: "probe" | "prepare" = "prepare",
): ExecutorServices {
  const { address, directory, target } = machine;
  const probed: ProbedResources = { asked: { images: [], volumes: [] } };
  return {
    vault: machineVault(target),
    platform: async () => {
      probed.asked = await configuredResources(directory);
      probed.prepared = await probeSsh(address, action, probed.asked);
      return probed.prepared;
    },
    query: (parameters) => queryRemoteRuntime(address, probed, parameters),
    image: async (engines) => {
      probed.asked = { images: [], volumes: [] };
      const reply = await requestMachine(address, { action: "image", engines });
      return z
        .object({ image: z.string().regex(/^sha256:[0-9a-f]{64}$/) })
        .parse(reply).image;
    },
    test: async (job, config, signal) => {
      const reply = await requestMachine(
        address,
        {
          action: "execute",
          job,
          runtime: config.runtime,
          image: config.images[job.engine]!,
        },
        signal,
      );
      return z.object({ text: z.literal("codebun-ready") }).parse(reply);
    },
  };
}

export async function prepareSshExecutor(
  core: DesktopSession,
  request: AutomaticExecutorRequest,
) {
  const machine = selectedMachine(core, request.context.target!);
  const preparation = {
    currentContext: () => ({
      ...machine.currentContext(),
      engine: request.context.engine,
    }),
    request,
    limits: executionPolicy(core),
  };
  return prepareLocalExecutor(
    preparation,
    machine.directory,
    remoteServices(machine),
  ).catch((failure) => {
    if (failure instanceof MachineFailure) return connectionReport(failure);
    throw failure;
  });
}

export async function dispatchSshJob(
  machine: SshMachine,
  job: ExecutionJob,
  signal: AbortSignal,
  receipt?: string,
) {
  const { address, directory, target } = machine;
  signal.throwIfAborted();
  const config = await readExecutorConfig(directory);
  if (!config.managed?.includes(job.engine))
    throw new ExecutorSetupError(
      "Execução isolada: nenhuma imagem confiável configurada",
    );
  if (!job.limits.internet || !job.limits.credentials)
    throw new ExecutorSetupError("Execução isolada: credenciais negadas");
  const account = config.accounts?.[job.engine];
  const key = config.secrets[job.engine];
  const apiKey =
    !account && key
      ? await machineVault(target)
          .read(key)
          .catch(() => null)
      : undefined;
  if (!account && !apiKey)
    throw new ExecutorSetupError("Execução isolada: credenciais negadas");
  return dispatchSshOperation(
    address,
    {
      action: "execute",
      receipt,
      job,
      runtime: config.runtime,
      image: config.images[job.engine]!,
      apiKey: apiKey ?? undefined,
      account,
    },
    signal,
  ).catch((failure) => {
    if (failure instanceof MachineFailure)
      throw new ExecutorSetupError(unreachableMachine);
    throw failure;
  });
}
