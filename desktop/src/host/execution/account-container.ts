import { fitExecutorLimits } from "./executor-capacity";
import { removeExecutorVolume, startManagedEgress } from "./egress";
import type { ExecutionJob } from "./job";
import {
  buildRunArguments,
  isAccountVolume,
  removeContainer,
  validateExecutorConfig,
} from "./podman";
import { resumePodmanMachine, runExecutorPodman } from "./podman-platform";

const ACCOUNT_COMMAND_TIMEOUT_MS = 30_000;
const ACCOUNT_USER = "65534";

export interface AccountLogin {
  engine: string;
  loginId: string;
  previousVolume?: string;
  image: string;
  runtime: "crun" | "krun";
  limits: ExecutionJob["limits"];
}

export function accountVolume({ engine, loginId }: AccountLogin) {
  return `codebun-account-${engine}-${loginId}`;
}

export function loginContainer({ loginId }: AccountLogin) {
  return `codebun-login-${loginId}`;
}

async function executePodman(argv: string[]) {
  const command = await runExecutorPodman(argv, {
    timeoutMs: ACCOUNT_COMMAND_TIMEOUT_MS,
  });
  if (command.code !== 0 || command.timedOut || command.truncated)
    throw new Error("Podman sign-in failed");
}

async function createLoginContainer(
  login: AccountLogin,
  networkArguments: string[],
  signal: AbortSignal,
) {
  const { engine, runtime, image, limits } = login;
  const config = validateExecutorConfig(
    {
      runtime,
      managed: [engine],
      images: { [engine]: image },
      accounts: { [engine]: accountVolume(login) },
    },
    "login",
  );
  const capacity = await fitExecutorLimits(limits, runExecutorPodman);
  const job = {
    engine,
    prompt: "",
    files: {},
    readOnly: true,
    limits: { ...limits, ...capacity, lan: false },
  };
  const command = await buildRunArguments(job, config, {
    containerName: loginContainer(login),
    login: true,
    signal,
    networkArguments,
  });
  await executePodman(command);
}

interface PreparedAccountLogin {
  close: (keep: boolean) => Promise<void>;
  retirePrevious: () => Promise<void>;
  discardCreated: () => Promise<void>;
}

export async function prepareAccountLogin(
  login: AccountLogin,
  signal: AbortSignal,
): Promise<PreparedAccountLogin> {
  const { engine, image, previousVolume, limits } = login;
  const volume = accountVolume(login);
  if (
    !limits.internet ||
    !limits.credentials ||
    !isAccountVolume(engine, volume) ||
    (previousVolume && !isAccountVolume(engine, previousVolume))
  )
    throw new Error("Invalid isolated account");
  if (
    process.platform !== "linux" &&
    (await resumePodmanMachine()).status !== "available"
  )
    throw new Error("Podman unavailable");
  const gateway = await startManagedEgress(
    engine,
    runExecutorPodman,
    signal,
    image,
  );
  let created = false;
  let cleaned = false;
  const cleanRuntime = async () => {
    if (cleaned) return;
    cleaned = true;
    await removeContainer(loginContainer(login)).catch(() => undefined);
    await gateway.close();
  };
  const discardCreated = async () => {
    await cleanRuntime();
    if (!created) return;
    created = false;
    await removeExecutorVolume(runExecutorPodman, volume);
  };
  const retirePrevious = async () => {
    if (previousVolume) {
      await removeExecutorVolume(runExecutorPodman, previousVolume);
    }
  };
  const close = async (keep: boolean) => {
    if (keep) await cleanRuntime();
    else await discardCreated();
  };
  try {
    await executePodman([
      "podman",
      "volume",
      "create",
      "--driver=local",
      "--uid=" + ACCOUNT_USER,
      "--gid=" + ACCOUNT_USER,
      volume,
    ]);
    created = true;
    await createLoginContainer(login, gateway.args, signal);
    return { close, retirePrevious, discardCreated };
  } catch (failure) {
    await close(false);
    throw failure;
  }
}
