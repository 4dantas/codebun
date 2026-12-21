import { createHash } from "node:crypto";

export const runtimeVersion = "1.4.3";
const maxArchiveBytes = 64 * 1024 * 1024;
const downloadTimeoutMs = 120_000;
const runtimePackages = {
  "linux-x64-baseline":
    "4kW2iuLPQLv3N6o21tLwD1ALhI75LFT9YvlpoHrkM6IalbuS3LNKcHc9ex5kAHifJEFFm0ExGx1Zj75wdDux7w==",
  "linux-aarch64":
    "ylogDFxDD+aRKO0TJauwDzCWM+rULvc85gRNZQ9CnY6rm2BU4GC2XUDi20bh67CIuB4Wt/0PL1xpsJ2hqplMww==",
  "linux-x64-musl-baseline":
    "3nExxN3RvQpRSTO4TWopzjtYugaKWeUykVuUenVC0GyRuxfozfXQx33jHL6Yppl6Pw6KZdy0ulwSVqbrCREY1g==",
  "linux-aarch64-musl":
    "5OJIbcVspZxIN/zQtrFYwLuJgaOlciGcynmwCtwKyg0rmXHJoNG0QyspiiLnDUDoVTSGY/nrn0QEbWKhu0QbEQ==",
  "darwin-x64-baseline":
    "LNaPWD3+5CEUvwapA0x6pmSZQxIliytv8sJuwf0M/FRn94D87UTxbwBeBDDXEVIuATzldk9qiMc4iG+ge91N4A==",
  "darwin-aarch64":
    "u2wAM9RzqyF4baO5oFVhcFUVWO1CCMLG6yC5/aPWCYGZPfL5ULMbeHt+0/3I0h3yaPx1m+PKSANO/61jPtDZcQ==",
} as const;

export type RuntimePackage = keyof typeof runtimePackages;
const downloads = new Map<RuntimePackage, Promise<Buffer>>();

export function runtimePackage(greeting: string): RuntimePackage | undefined {
  const target =
    /^CODEBUN_RUNTIME (Linux|Darwin) (aarch64|arm64|x86_64) (musl|default)\r?$/m.exec(
      greeting,
    );
  if (!target) return;
  const platform = target[1] === "Linux" ? "linux" : "darwin";
  const library = target[3] === "musl" ? "-musl" : "";
  const architecture =
    target[2] === "x86_64"
      ? "x64" + library + "-baseline"
      : "aarch64" + library;
  const name = platform + "-" + architecture;
  if (Object.hasOwn(runtimePackages, name)) return name as RuntimePackage;
}

export async function verifyArchive(response: Response, name: RuntimePackage) {
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get("content-length")) > maxArchiveBytes
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Runtime package unavailable");
  }
  const hash = createHash("sha512");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    size += chunk.byteLength;
    if (size > maxArchiveBytes) {
      await reader.cancel();
      throw new Error("Runtime package too large");
    }
    hash.update(chunk);
    chunks.push(chunk);
  }
  if (hash.digest("base64") !== runtimePackages[name])
    throw new Error("Invalid runtime package");
  return Buffer.concat(chunks);
}

export function downloadRuntime(name: RuntimePackage) {
  const current = downloads.get(name);
  if (current) return current;
  const packageName = "bun-" + name;
  const url =
    "https://registry.npmjs.org/@oven/" +
    packageName +
    "/-/" +
    packageName +
    "-" +
    runtimeVersion +
    ".tgz";
  const pending = fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(downloadTimeoutMs),
  })
    .then((response) => verifyArchive(response, name))
    .finally(() => downloads.delete(name));
  downloads.set(name, pending);
  return pending;
}
