import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ExecutorSetupError } from "./executor-setup-error";

export const CONFIG_FILE = "executor.json";

export const NETWORK_KEYS = ["internetNetwork", "lanNetwork", "fullNetwork"] as const;

export const CONFIG_KEYS: string[] = [
  "runtime",
  "images",
  "secrets",
  "managed",
  "accounts",
  "previousImages",
  ...NETWORK_KEYS,
];

export const UNRESTRICTED_NETWORKS = [
  "host",
  "bridge",
  "podman",
  "pasta",
  "slirp4netns",
  "private",
  "default",
  "none",
];

export const PODMAN_OBJECT_NAME = /^[a-z0-9][a-z0-9_.-]*$/i;

export const IMAGE_REFERENCE = /^[a-z0-9][a-z0-9_.\/:@-]*$/i;

const PINNED_IMAGE = /^(sha256:)?[a-f0-9]{64}$/;

export interface ExecutorConfig {
  runtime: "krun" | "crun";
  images: Record<string, string>;
  managed?: string[];
  accounts?: Record<string, string>;
  previousImages?: Record<string, string>;
  internetNetwork?: string;
  lanNetwork?: string;
  fullNetwork?: string;
  secrets: Record<string, string>;
}

export async function readExecutorConfig(
  directory: string,
): Promise<ExecutorConfig> {
  const path = join(directory, CONFIG_FILE);
  const text = await readFile(path, "utf8").catch((cause) => {
    throw new ExecutorSetupError(
      `Execução isolada não configurada: não foi possível ler ${path}`,
      { cause },
    );
  });
  let declared: unknown;
  try {
    declared = JSON.parse(text);
  } catch {
    throw new ExecutorSetupError(
      `${path} inválido: verifique a sintaxe do JSON`,
    );
  }
  return validateExecutorConfig(declared, path);
}

type Reject = (reason: string) => ExecutorSetupError;
type Declared = Record<string, unknown>;

export function validateExecutorConfig(
  declared: unknown,
  path: string,
): ExecutorConfig {
  const invalid = (reason: string) =>
    new ExecutorSetupError(`${path} inválido: ${reason}`);
  if (!isPlainObject(declared)) throw invalid("esperado um objeto JSON");
  requireKnownKeys(declared, invalid);
  const core = readCoreSettings(declared, invalid);
  const managed = readManagedEngines(declared, core, invalid);
  const accounts = readAccounts(declared, invalid);
  const previousImages = readPreviousImages(declared, managed, invalid);
  requireAdministratorNetworks(declared, invalid);
  const { runtime, images, secrets } = core;
  const { internetNetwork, lanNetwork, fullNetwork } = declared;
  return {
    runtime,
    images,
    ...(managed ? { managed } : {}),
    ...(accounts ? { accounts } : {}),
    ...(previousImages ? { previousImages } : {}),
    internetNetwork: internetNetwork as string | undefined,
    lanNetwork: lanNetwork as string | undefined,
    fullNetwork: fullNetwork as string | undefined,
    secrets,
  };
}

function requireKnownKeys(declared: Declared, invalid: Reject) {
  const unknownKey = Object.keys(declared).find(
    (key) => !CONFIG_KEYS.includes(key),
  );
  if (unknownKey !== undefined)
    throw invalid(`chave desconhecida "${unknownKey}"`);
}

function readCoreSettings(declared: Declared, invalid: Reject) {
  const { runtime = "krun", images, secrets = {} } = declared;
  if (runtime !== "krun" && runtime !== "crun")
    throw invalid('"runtime" deve ser "krun" ou "crun"');
  if (!isNameMap(images, IMAGE_REFERENCE))
    throw invalid('"images" deve mapear engine para imagem local');
  if (!isNameMap(secrets, PODMAN_OBJECT_NAME))
    throw invalid('"secrets" deve mapear engine para nome de secret');
  return { runtime: runtime as ExecutorConfig["runtime"], images, secrets };
}

function readManagedEngines(
  declared: Declared,
  core: ReturnType<typeof readCoreSettings>,
  invalid: Reject,
) {
  const { managed, accounts } = declared;
  if (managed === undefined) return undefined;
  const credentials = { ...core, hasAccounts: !!accounts };
  if (
    !Array.isArray(managed) ||
    managed.some((engine) => !isPinnedManagedEngine(engine, credentials))
  )
    throw invalid('"managed" exige imagens fixadas e credenciais dedicadas');
  return managed as string[];
}

function isPinnedManagedEngine(
  engine: unknown,
  {
    images,
    secrets,
    hasAccounts,
  }: {
    images: Record<string, string>;
    secrets: Record<string, string>;
    hasAccounts: boolean;
  },
) {
  if (typeof engine !== "string" || !/^[a-z][a-z0-9-]*$/.test(engine))
    return false;
  if (!PINNED_IMAGE.test(images[engine] ?? "")) return false;
  const needsSecret = !hasAccounts || Object.hasOwn(secrets, engine);
  if (!needsSecret) return true;
  return !!secrets[engine]?.startsWith(`codebun-managed-${engine}-`);
}

function readAccounts({ accounts }: Declared, invalid: Reject) {
  if (accounts === undefined) return undefined;
  if (
    !isNameMap(accounts, PODMAN_OBJECT_NAME) ||
    Object.entries(accounts).some(
      ([engine, name]) => !isAccountVolume(engine, name),
    )
  )
    throw invalid('"accounts" exige volumes de conta isolados');
  return accounts;
}

function readPreviousImages(
  { previousImages }: Declared,
  managed: string[] | undefined,
  invalid: Reject,
) {
  if (previousImages === undefined) return undefined;
  if (
    !isNameMap(previousImages, PINNED_IMAGE) ||
    Object.keys(previousImages).some((engine) => !managed?.includes(engine))
  )
    throw invalid('"previousImages" exige imagens gerenciadas com ID fixo');
  return previousImages;
}

function requireAdministratorNetworks(declared: Declared, invalid: Reject) {
  const unsafeKey = NETWORK_KEYS.find(
    (key) =>
      declared[key] !== undefined && !isAdministratorNetworkName(declared[key]),
  );
  if (unsafeKey)
    throw invalid(`"${unsafeKey}" deve ser uma rede própria do administrador`);
}

export function isAccountVolume(engine: string, name: string) {
  const prefix = `codebun-account-${engine}-`;
  return (
    /^[a-z][a-z0-9-]*$/.test(engine) &&
    name.startsWith(prefix) &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(
      name.slice(prefix.length),
    )
  );
}

export function isPlainObject(
  candidate: unknown,
): candidate is Record<string, unknown> {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    !Array.isArray(candidate)
  );
}

export function isNameMap(
  candidate: unknown,
  allowedName: RegExp,
): candidate is Record<string, string> {
  return (
    isPlainObject(candidate) &&
    Object.values(candidate).every(
      (name) => typeof name === "string" && allowedName.test(name),
    )
  );
}

export function isAdministratorNetworkName(
  candidate: unknown,
): candidate is string {
  return (
    typeof candidate === "string" &&
    PODMAN_OBJECT_NAME.test(candidate) &&
    !UNRESTRICTED_NETWORKS.includes(candidate)
  );
}
