import { isRegistryEngine, registryEngineId } from "../../../domain/types";
import type {
  RegistryAgent,
  RegistryBinaryTarget,
  RegistryDistributionKind,
  RegistryPackageRunner,
} from "../../../domain/agent-registry";

export const acpRegistryUrl =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

const maxRegistryBytes = 4 * 1024 * 1024;
const maxTextLength = 2000;
const exactVersion =
  "v?[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?";
const exactNpxPackage = new RegExp(
  `^(?:@[^/@\\s]+/[^@\\s]+|[a-z0-9][a-z0-9._-]*)@${exactVersion}$`,
  "i",
);
const exactUvxPackage = new RegExp(`^[a-z0-9][a-z0-9._-]*(?:@|==)${exactVersion}$`, "i");
const sha256Pattern = /^[a-f0-9]{64}$/;
const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);

export type RegistryLaunch =
  | { kind: "binary"; target: RegistryBinaryTarget }
  | { kind: "npx" | "uvx"; runner: RegistryPackageRunner };

const asText = (value: unknown, limit = maxTextLength) =>
  typeof value === "string" ? value.trim().slice(0, limit) : "";

const asTextList = (value: unknown) =>
  Array.isArray(value) ? value.map((entry) => asText(entry, 200)).filter(Boolean) : [];

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry[0]) && typeof entry[1] === "string",
    ),
  );
}

export function isAllowedDownloadUrl(url: string) {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && loopbackHosts.has(parsed.hostname))
    );
  } catch {
    return false;
  }
}

export function normalizeRegistryCommand(command: string) {
  const parts = command.replace(/^\.\//, "").split("/");
  return parts.every((part) => part && part !== "." && part !== ".." && !part.includes("\\"))
    ? parts.join("/")
    : undefined;
}

function readBinaryTarget(value: any): RegistryBinaryTarget | undefined {
  const archive = asText(value?.archive);
  const cmd = normalizeRegistryCommand(asText(value?.cmd, 400));
  const sha256 = asText(value?.sha256, 64).toLowerCase();
  if (!isAllowedDownloadUrl(archive) || !cmd) return undefined;
  if (value?.sha256 !== undefined && !sha256Pattern.test(sha256)) return undefined;
  return {
    archive,
    cmd,
    args: asTextList(value?.args),
    env: asStringRecord(value?.env),
    ...(sha256 ? { sha256 } : {}),
  };
}

function readRunner(value: any, pattern: RegExp): RegistryPackageRunner | undefined {
  const packageName = asText(value?.package, 256);
  if (!pattern.test(packageName)) return undefined;
  return { package: packageName, args: asTextList(value?.args), env: asStringRecord(value?.env) };
}

function readDistribution(value: any): RegistryAgent["distribution"] {
  const binary = Object.fromEntries(
    Object.entries(value?.binary && typeof value.binary === "object" ? value.binary : {})
      .map(([target, entry]) => [target, readBinaryTarget(entry)] as const)
      .filter((entry): entry is [string, RegistryBinaryTarget] => !!entry[1]),
  );
  const npx = readRunner(value?.npx, exactNpxPackage);
  const uvx = readRunner(value?.uvx, exactUvxPackage);
  return {
    ...(Object.keys(binary).length ? { binary } : {}),
    ...(npx ? { npx } : {}),
    ...(uvx ? { uvx } : {}),
  };
}

const versionPattern = /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/;
const isSafeVersion = (version: string) => versionPattern.test(version) && !version.includes("..");

function readAgent(value: any): RegistryAgent | undefined {
  const id = asText(value?.id, 64);
  const version = asText(value?.version, 64);
  if (!isRegistryEngine(registryEngineId(id)) || !isSafeVersion(version)) return undefined;
  const distribution = readDistribution(value?.distribution);
  if (!Object.keys(distribution).length) return undefined;
  const optional = (key: string) => {
    const text = asText(value?.[key], 400);
    return text ? { [key]: text } : {};
  };
  return {
    id,
    name: asText(value?.name, 120) || id,
    version,
    description: asText(value?.description),
    authors: asTextList(value?.authors),
    ...optional("license"),
    ...optional("repository"),
    ...optional("website"),
    ...optional("icon"),
    distribution,
  };
}

export function parseRegistry(document: unknown): RegistryAgent[] {
  const agents = (document as { agents?: unknown })?.agents;
  if (!Array.isArray(agents)) throw new Error("ACP registry has no agent list");
  const seen = new Set<string>();
  return agents.flatMap((entry) => {
    const agent = readAgent(entry);
    if (!agent || seen.has(agent.id)) return [];
    seen.add(agent.id);
    return [agent];
  });
}

export function platformTarget(platform: string, arch: string) {
  const system = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : undefined;
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : undefined;
  return system && cpu ? `${system}-${cpu}` : undefined;
}

export function chooseLaunch(
  agent: RegistryAgent,
  target = platformTarget(process.platform, process.arch),
): RegistryLaunch | undefined {
  const binary = target ? agent.distribution.binary?.[target] : undefined;
  if (binary) return { kind: "binary", target: binary };
  const kinds: Array<Exclude<RegistryDistributionKind, "binary">> = ["npx", "uvx"];
  for (const kind of kinds) {
    const runner = agent.distribution[kind];
    if (runner) return { kind, runner };
  }
  return undefined;
}

export async function fetchRegistry(
  url = acpRegistryUrl,
  get: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<RegistryAgent[]> {
  const response = await get(url, { signal });
  if (!response.ok) throw new Error(`ACP registry: HTTP ${response.status}`);
  const body = await response.arrayBuffer();
  if (body.byteLength > maxRegistryBytes) throw new Error("ACP registry is too large");
  return parseRegistry(JSON.parse(new TextDecoder().decode(body)));
}
