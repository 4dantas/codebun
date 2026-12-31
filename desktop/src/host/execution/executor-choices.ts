import { executorVault } from "./executor-credentials";
import { availableRuntimes, type PodmanQuery } from "./podman-query";
import type { ExecutorSetupRequest, ExecutorContext, LocalExecutorReport } from "../../contracts/local-executor";
import { t } from "../../../../src/i18n/core";
import {
  CONFIG_FILE,
  type ExecutorConfig,
  isAdministratorNetworkName,
  networkKey,
  validateExecutorConfig,
} from "./podman";
import { CODEX_IMAGE } from "./codex-image";
import { configurationRevision } from "./executor-commit";

export function compatibleImages(images: string[], engine: string) {
  const named = images
    .filter(
      (image) =>
        !image.includes("<none>") &&
        image !== CODEX_IMAGE &&
        !/^localhost\/codebun-[a-z]+:[0-9a-f]{64}$/.test(image),
    )
    .sort();
  if (engine === "codex" && images.includes(CODEX_IMAGE))
    named.unshift(CODEX_IMAGE);
  return named;
}

export async function listChoices(
  context: ExecutorContext,
  query: PodmanQuery,
  config?: ExecutorConfig,
): Promise<LocalExecutorReport> {
  const needsImage = !config || !Object.hasOwn(config.images, context.engine);
  const needsNetwork =
    (context.internet || context.lan) && !config?.[networkKey(context)];
  const needsSecret =
    context.credentials &&
    (!config || !Object.hasOwn(config.secrets, context.engine));
  const [runtimes, images, networks, secrets] = await Promise.all([
    availableRuntimes(query),
    needsImage ? query(["images", "--format", "{{.Repository}}:{{.Tag}}"]) : [],
    needsNetwork ? query(["network", "ls", "--format", "{{.Name}}"]) : [],
    needsSecret ? query(["secret", "ls", "--format", "{{.Name}}"]) : [],
  ]);
  if (!images || !networks || !secrets) return { status: "podman" };
  if (!runtimes.length || (config && !runtimes.includes(config.runtime)))
    return { status: "runtime" };
  return {
    status: "missing",
    ...(config ? { revision: configurationRevision(config) } : { runtimes }),
    ...(needsImage ? { images: compatibleImages(images, context.engine) } : {}),
    ...(needsNetwork
      ? { networks: networks.filter(isAdministratorNetworkName).sort() }
      : {}),
    ...(needsSecret
      ? {
          secrets: secrets
            .filter((name) => !name.startsWith("codebun-managed-"))
            .sort(),
        }
      : {}),
  };
}

export async function checkResources(
  context: ExecutorContext,
  config: ExecutorConfig,
  query: PodmanQuery,
  vault = executorVault,
): Promise<LocalExecutorReport> {
  const blocker = await environmentBlocker(context, config, query);
  if (blocker) return { status: blocker };
  const network = await networkState(context, config, query);
  if (network === "network") return { status: network };
  const status = await readinessState(context, config, {
    query,
    vault,
    isNetworkMissing: network === "missing",
  });
  return { status };
}

function installedImage(context: ExecutorContext, config: ExecutorConfig) {
  const { engine } = context;
  return Object.hasOwn(config.images, engine) && config.images[engine];
}

async function environmentBlocker(
  context: ExecutorContext,
  config: ExecutorConfig,
  query: PodmanQuery,
) {
  const { engine, credentials, internet } = context;
  const image = installedImage(context, config);
  if (image && !(await isImageUsable(image, engine, query))) return "image";
  const requiresSignIn =
    !!config.managed?.includes(engine) || image === CODEX_IMAGE;
  if (requiresSignIn && (!credentials || !internet)) return "permissions";
}

async function readinessState(
  context: ExecutorContext,
  config: ExecutorConfig,
  { query, vault, isNetworkMissing }: {
    query: PodmanQuery;
    vault: typeof executorVault;
    isNetworkMissing: boolean;
  },
) {
  const { engine, credentials } = context;
  const isMissing = !installedImage(context, config) || isNetworkMissing;
  const completeness = isMissing ? "missing" : "ready";
  if (!credentials) return completeness;
  const secret =
    Object.hasOwn(config.secrets, engine) && config.secrets[engine];
  if (config.managed?.includes(engine)) return managedKeyState(secret, vault);
  if (!secret) return "missing";
  if (!(await query(["secret", "exists", secret]))) return "secret";
  return completeness;
}

async function isImageUsable(
  image: string,
  engine: string,
  query: PodmanQuery,
) {
  if (image === CODEX_IMAGE && engine !== "codex") return false;
  return !!(await query(["image", "exists", image]));
}

async function networkState(
  context: ExecutorContext,
  config: ExecutorConfig,
  query: PodmanQuery,
) {
  const managed = config.managed?.includes(context.engine);
  if (managed || (!context.internet && !context.lan)) return "ready";
  const network = config[networkKey(context)];
  if (!network) return "missing";
  return (await query(["network", "exists", network])) ? "ready" : "network";
}

async function managedKeyState(
  secret: string | false,
  vault: typeof executorVault,
) {
  const key = secret && (await vault.read(secret).catch(() => null));
  return key ? "ready" : "secret";
}

export function selectedConfig(
  request: ExecutorSetupRequest,
  available: LocalExecutorReport,
  previous?: ExecutorConfig,
) {
  const { context, choices } = request;
  const { engine } = context;
  const { runtime, image, network, secret } = choices;
  const offersEveryChoice = [
    isOffered(available.runtimes, runtime),
    isOffered(available.images, image),
    isOffered(available.networks, network),
    isOffered(available.secrets, secret),
  ].every(Boolean);
  if (available.status !== "missing" || !offersEveryChoice)
    throw new Error(t("execution.optionsChanged"));
  return validateExecutorConfig(
    {
      ...previous,
      runtime: previous?.runtime ?? runtime,
      images: {
        ...previous?.images,
        ...(available.images ? { [engine]: image } : {}),
      },
      ...(available.networks ? { [networkKey(context)]: network } : {}),
      secrets: {
        ...previous?.secrets,
        ...(available.secrets ? { [engine]: secret } : {}),
      },
    },
    CONFIG_FILE,
  );
}

function isOffered<Choice extends string>(
  options: Choice[] | undefined,
  chosen: Choice | undefined,
) {
  return !options || (!!chosen && options.includes(chosen));
}
