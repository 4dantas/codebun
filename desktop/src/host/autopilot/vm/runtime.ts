import { access, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { run } from "../../../../../src/adapters/process/process";
import { downloadVerified } from "../../../../../src/adapters/process/verified-download";
import { didPodmanSucceed, type ContainerRuntime } from "./podman";

const FEDORA_RELEASE = "1.fc43";
const RUNTIME_VERSION = "fedora43-libkrun-1.19.8-libkrunfw-5.6.2";
const KOJI_PACKAGES = "https://kojipkgs.fedoraproject.org/packages";
const DOWNLOAD_TIMEOUT_MS = 120_000;
const EXTRACT_TIMEOUT_MS = 30_000;
const VERSION_TIMEOUT_MS = 5000;
const MAX_RPM_BYTES = 16 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 48 * 1024 * 1024;
const RPM_EXTRACTORS = ["rpm2cpio", "cpio"];
const PACKAGES = [
  {
    name: "libkrun", version: "1.19.8",
    sha256: {
      x86_64: "b42729c39bdedd729ebe53ac531f8fd1ddea3cae3e15aa1bffa111db6e30659d",
      aarch64: "ddcd9630f4065beae744f145b41491223aff00fa93c9696709d163127e7c9a64",
    },
  },
  {
    name: "libkrunfw", version: "5.6.2",
    sha256: {
      x86_64: "484f811b7a476040a2fc8d48df3d8daddced3d76cc49cca5889e0beb7d913c60",
      aarch64: "94ac9a4a879376ae9c09d780cfe85a13ba753c18d91527ee296b55c6ded4551e",
    },
  },
] as const;

export interface RuntimeDependencies {
  architecture: string;
  runtimeDirectory: string;
  findExecutable: (name: string) => string | null;
  canOpenKvm: () => Promise<boolean>;
  execute: typeof run;
  download: typeof downloadVerified;
}

export async function supportsKrunInCrun(executable: string, execute: typeof run, signal?: AbortSignal) {
  const report = await execute([executable, "--version"], { signal, timeoutMs: VERSION_TIMEOUT_MS }).catch(() => undefined);
  signal?.throwIfAborted();
  return !!report && didPodmanSucceed(report) && /(?:^|\s)\+LIBKRUN(?:\s|$)/.test(report.stdout.toString());
}

function fedoraArchitecture(architecture: string) {
  if (architecture === "x64") return "x86_64";
  if (architecture === "arm64") return "aarch64";
}

function downloadedKrunPath(dependencies: RuntimeDependencies) {
  return join(dependencies.runtimeDirectory, RUNTIME_VERSION, "krun");
}

export async function resolveRuntime(kind: ContainerRuntime["kind"], dependencies: RuntimeDependencies) {
  if (kind === "crun") {
    const executable = dependencies.findExecutable("crun");
    return executable ? { kind, executable } : undefined;
  }
  if (!await dependencies.canOpenKvm()) return;
  const executable = kind === "systemKrun"
    ? dependencies.findExecutable("krun")
    : dependencies.findExecutable(downloadedKrunPath(dependencies));
  if (executable) return { kind, executable };
}

export async function canPrepareKrun(dependencies: RuntimeDependencies, signal?: AbortSignal) {
  if (!fedoraArchitecture(dependencies.architecture) || !await dependencies.canOpenKvm()) return false;
  const crun = dependencies.findExecutable("crun");
  return !!crun && RPM_EXTRACTORS.every((extractor) => dependencies.findExecutable(extractor)) &&
    await supportsKrunInCrun(crun, dependencies.execute, signal);
}

interface PackageExtraction {
  rpmPath: string;
  library: string;
  staging: string;
}

async function extractPackage(
  { rpmPath, library, staging }: PackageExtraction,
  dependencies: RuntimeDependencies,
  signal: AbortSignal,
) {
  const archive = await dependencies.execute(["rpm2cpio", rpmPath], {
    signal, timeoutMs: EXTRACT_TIMEOUT_MS, maxOutput: MAX_EXTRACTED_BYTES,
  });
  if (!didPodmanSucceed(archive)) throw new Error(archive.stderr.trim() || "Could not unpack Autopiloto runtime RPM");
  const extracted = await dependencies.execute([
    "cpio", "--extract", "--make-directories", "--no-absolute-filenames", "--no-preserve-owner", "--quiet",
    `./usr/lib64/${library}.so.*`,
  ], { cwd: staging, input: archive.stdout, signal, timeoutMs: EXTRACT_TIMEOUT_MS });
  if (!didPodmanSucceed(extracted)) throw new Error(extracted.stderr.trim() || "Could not extract Autopiloto library");
}

function quoteShellArgument(argument: string) {
  return "'" + argument.replaceAll("'", "'\"'\"'") + "'";
}

async function fetchRuntimePackages(
  staging: string,
  architecture: NonNullable<ReturnType<typeof fedoraArchitecture>>,
  dependencies: RuntimeDependencies,
  installSignal: AbortSignal,
) {
  const signal = AbortSignal.any([installSignal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  for (const rpm of PACKAGES) {
    const file = `${rpm.name}-${rpm.version}-${FEDORA_RELEASE}.${architecture}.rpm`;
    const destination = join(staging, file);
    await dependencies.download({
      url: `${KOJI_PACKAGES}/${rpm.name}/${rpm.version}/${FEDORA_RELEASE}/${architecture}/${file}`,
      destination, sha256: rpm.sha256[architecture], maxBytes: MAX_RPM_BYTES, signal,
    });
    await extractPackage({ rpmPath: destination, library: rpm.name, staging }, dependencies, signal);
    await rm(destination);
  }
  await Promise.all([
    access(join(staging, "usr/lib64/libkrun.so.1")),
    access(join(staging, "usr/lib64/libkrunfw.so.5")),
  ]);
}

export async function installDownloadedKrun(dependencies: RuntimeDependencies, signal: AbortSignal): Promise<ContainerRuntime> {
  const cached = await resolveRuntime("downloadedKrun", dependencies);
  if (cached) return cached;
  const architecture = fedoraArchitecture(dependencies.architecture);
  const crun = dependencies.findExecutable("crun");
  if (!architecture || !crun || !await canPrepareKrun(dependencies, signal))
    throw new Error("Autopiloto runtime libraries are unavailable");
  await mkdir(dependencies.runtimeDirectory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(dependencies.runtimeDirectory, ".install-"));
  try {
    await fetchRuntimePackages(staging, architecture, dependencies, signal);
    const wrapper = [
      "#!/bin/bash",
      'export LD_LIBRARY_PATH="${0%/*}/usr/lib64"',
      `exec -a krun ${quoteShellArgument(crun)} "$@"`,
      "",
    ].join("\n");
    await writeFile(join(staging, "krun"), wrapper, { mode: 0o700 });
    signal.throwIfAborted();
    await rename(staging, join(dependencies.runtimeDirectory, RUNTIME_VERSION)).catch(async (error) => {
      if (!await resolveRuntime("downloadedKrun", dependencies)) throw error;
    });
    return { executable: downloadedKrunPath(dependencies), kind: "downloadedKrun" };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
