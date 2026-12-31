import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "../process/process";
import { registryRoot } from "./registry-files";
import { writeAtomic } from "./write-atomic";

const KEYCHAIN_SERVICE = "codebun";
const SECRET_COMMAND_TIMEOUT_MS = 10_000;
const PRIVATE_FILE_MODE = 0o600;

type SecretBackend = "keychain" | "file";

export interface SecretStore {
  read(account: string): Promise<string | undefined>;
  write(account: string, secret: string): Promise<void>;
  remove(account: string): Promise<void>;
}

export const secretsFile = () => join(registryRoot(), "secrets.json");

export async function writePrivateFile(file: string, content: string) {
  await writeAtomic(file, content, PRIVATE_FILE_MODE);
}

async function readSecretsFile(): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(secretsFile(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function secretNamesInFile(accountPrefix: string) {
  return Object.keys(await readSecretsFile())
    .filter((account) => account.startsWith(accountPrefix))
    .map((account) => account.slice(accountPrefix.length));
}

const fileStore: SecretStore = {
  async read(account) {
    return (await readSecretsFile())[account];
  },
  async write(account, secret) {
    const secrets = await readSecretsFile();
    secrets[account] = secret;
    await writePrivateFile(secretsFile(), JSON.stringify(secrets, null, 2) + "\n");
  },
  async remove(account) {
    const secrets = await readSecretsFile();
    if (!(account in secrets)) return;
    delete secrets[account];
    await writePrivateFile(secretsFile(), JSON.stringify(secrets, null, 2) + "\n");
  },
};

async function runSecretCommand(argv: string[], input?: string) {
  const outcome = await run(argv, { input, timeoutMs: SECRET_COMMAND_TIMEOUT_MS });
  return { succeeded: outcome.code === 0 && !outcome.timedOut, output: outcome.stdout.toString() };
}

const linuxKeychain: SecretStore = {
  async read(account) {
    const lookup = await runSecretCommand(["secret-tool", "lookup", "service", KEYCHAIN_SERVICE, "account", account]);
    return lookup.succeeded ? lookup.output : undefined;
  },
  async write(account, secret) {
    const stored = await runSecretCommand(
      ["secret-tool", "store", `--label=CodeBun ${account}`, "service", KEYCHAIN_SERVICE, "account", account],
      secret,
    );
    if (!stored.succeeded) throw new Error(`secret-tool store failed for ${account}`);
  },
  async remove(account) {
    await runSecretCommand(["secret-tool", "clear", "service", KEYCHAIN_SERVICE, "account", account]);
  },
};

const quoteSecurityArgument = (argument: string) => `"${argument.replace(/["\\]/g, "\\$&")}"`;

const macosKeychain: SecretStore = {
  async read(account) {
    const lookup = await runSecretCommand(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"]);
    return lookup.succeeded ? lookup.output.replace(/\n$/, "") : undefined;
  },
  async write(account, secret) {
    if (/[\r\n]/.test(secret)) throw new Error(`security cannot store a multi-line secret for ${account}`);
    const stored = await runSecretCommand(
      ["security", "-i"],
      `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${quoteSecurityArgument(account)} -w ${quoteSecurityArgument(secret)}\n`,
    );
    if (!stored.succeeded) throw new Error(`security add-generic-password failed for ${account}`);
  },
  async remove(account) {
    await runSecretCommand(["security", "delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account]);
  },
};

function requestedBackend(): SecretBackend | undefined {
  const requested = process.env.CODEBUN_SECRET_STORE?.trim();
  return requested === "file" || requested === "keychain" ? requested : undefined;
}

function platformKeychain(): SecretStore | undefined {
  if (process.platform === "linux" && Bun.which("secret-tool")) return linuxKeychain;
  if (process.platform === "darwin" && Bun.which("security")) return macosKeychain;
  return undefined;
}

function keychainWithLegacyReads(keychain: SecretStore): SecretStore {
  return {
    async read(account) {
      return (await keychain.read(account).catch(() => undefined)) ?? (await fileStore.read(account));
    },
    async write(account, secret) {
      await keychain.write(account, secret);
      await fileStore.remove(account);
    },
    async remove(account) {
      await keychain.remove(account).catch(() => {});
      await fileStore.remove(account);
    },
  };
}

const systemStore: SecretStore = {
  async read(name) {
    return (await Bun.secrets.get({service: KEYCHAIN_SERVICE, name})) ?? undefined;
  },
  async write(name, secret) {
    await Bun.secrets.set({service: KEYCHAIN_SERVICE, name, value: secret, persist: "local"});
  },
  async remove(name) {
    await Bun.secrets.delete({service: KEYCHAIN_SERVICE, name});
  },
};

export function secretStore(): SecretStore {
  if (requestedBackend() === "file") return fileStore;
  return keychainWithLegacyReads(platformKeychain() ?? systemStore);
}

export const mcpSecretPrefix = (serverName: string) => `mcp/${serverName}/`;

export const mcpSecretAccount = (serverName: string, field: "env" | "headers" | "oauth", key: string) =>
  `${mcpSecretPrefix(serverName)}${field}/${key}`;
