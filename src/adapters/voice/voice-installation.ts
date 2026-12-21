import { installKokoro, kokoroDownloadBytes } from "./kokoro-installation";
import {
  kokoroInstalled,
  kokoroLanguages,
  kokoroSpeakers,
  kokoroVersion,
} from "./kokoro";
import { downloadVoiceFile } from "./voice-download";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { t } from "../../i18n/core";
import { stateDirectory } from "../storage/store";
import { runVoiceCommand } from "./voice-process";

export const voiceDirectory = () =>
  process.env.CODEBUN_VOICE_DIR || join(stateDirectory(), "voice");

export interface VoicePart {
  dir: string;
  url: string;
  sha256: string;
  bytes: number;
  probe: string;
}

const release = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const runtimeArchives: Record<
  string,
  [name: string, sha256: string, bytes: number]
> = {
  "linux-x64": [
    "linux-x64-shared",
    "2e823376987c3b6960d50726b6560155e2ad92da0b8b3886325773225ec6bdec",
    28e6,
  ],
  "linux-arm64": [
    "linux-aarch64-shared-cpu",
    "a8fc9fb3940d1aa3f83136767742b05068f00253f560d53c4f5aeb75ab4cb350",
    28e6,
  ],
  "darwin-arm64": [
    "osx-arm64-shared",
    "5e874d3c9b3d6b8c71f7c09e3a9fb9ae846c3009129d302b398d1f7aedb69f84",
    20e6,
  ],
  "darwin-x64": [
    "osx-x64-shared",
    "100315fbb174de2d7fec92b67d28c4128499daf3a6f47b4da6350252680d178f",
    23e6,
  ],
  "win32-x64": [
    "win-x64-shared-MD-Release",
    "ce987d5bfca42c74b54f7b3bbaaa8c1febe3c5cd0fea8f94be80ea30e72f1f61",
    22e6,
  ],
};
const executableName = (name: string) =>
  name + (process.platform === "win32" ? ".exe" : "");

function voiceParts(): VoicePart[] {
  const runtime = runtimeArchives[`${process.platform}-${process.arch}`];
  if (!runtime) return [];
  const [archiveName, archiveChecksum, archiveBytes] = runtime;
  return [
    {
      dir: "runtime",
      url: `${release}/v2.0.1/sherpa-onnx-v2.0.1-${archiveName}.tar.bz2`,
      sha256: archiveChecksum,
      bytes: archiveBytes,
      probe: join("bin", executableName("sherpa-onnx-offline")),
    },
    {
      dir: "stt",
      url: `${release}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2`,
      sha256:
        "1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9",
      bytes: 487e6,
      probe: "encoder.int8.onnx",
    },
    {
      dir: "tts",
      url: `${release}/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2`,
      sha256:
        "82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427",
      bytes: 129e6,
      probe: "vocoder.int8.onnx",
    },
  ];
}

const missingVoiceParts = (parts: VoicePart[]) =>
  parts.filter(
    (part) => !existsSync(join(voiceDirectory(), part.dir, part.probe)),
  );
export const voiceSupported = () => voiceParts().length > 0;
const recognitionParts = () =>
  voiceParts().filter((part) => part.dir !== "tts");
export const recognitionInstalled = () =>
  voiceSupported() && !missingVoiceParts(recognitionParts()).length;
export const supertonicInstalled = () =>
  existsSync(join(voiceDirectory(), "tts", "vocoder.int8.onnx"));
export const kokoroDirectory = () => join(voiceDirectory(), kokoroVersion);
export const hasKokoro = (language?: string) =>
  (!language || kokoroLanguages.includes(language)) &&
  kokoroInstalled(kokoroDirectory());
export const voiceInstalled = (language?: string) =>
  recognitionInstalled() && (supertonicInstalled() || hasKokoro(language));

export function kokoroState(language: string) {
  const speakers = kokoroSpeakers(language);
  if (!speakers || !voiceSupported()) return;
  const installed = hasKokoro();
  const recognitionBytes = missingVoiceParts(recognitionParts()).reduce(
    (sum, part) => sum + part.bytes,
    0,
  );
  return {
    installed: installed && recognitionBytes === 0,
    downloadBytes: recognitionBytes + (installed ? 0 : kokoroDownloadBytes),
    speakers,
  };
}

export const voiceDownloadSize = () =>
  missingVoiceParts(voiceParts()).reduce((sum, part) => sum + part.bytes, 0);

async function installVoicePart(
  part: VoicePart,
  installRoot: string,
  reportBytes: (bytes: number) => void,
  signal?: AbortSignal,
) {
  const archivePath = join(installRoot, `${part.dir}.${process.pid}.tar.bz2`);
  const stagingPath = join(installRoot, `${part.dir}.${process.pid}.new`);
  const installedPath = join(installRoot, part.dir);
  try {
    await downloadVoiceFile(part, archivePath, reportBytes, { signal });
    await mkdir(stagingPath);
    await runVoiceCommand([
      "tar",
      "-xjf",
      archivePath,
      "-C",
      stagingPath,
      "--strip-components=1",
    ]);
    signal?.throwIfAborted();
    if (!existsSync(join(installedPath, part.probe))) {
      await rm(installedPath, { recursive: true, force: true });
      await rename(stagingPath, installedPath);
    }
  } finally {
    await rm(archivePath, { force: true });
    await rm(stagingPath, { recursive: true, force: true });
  }
}

export async function installParts(
  parts: VoicePart[],
  onProgress: (fraction: number) => void = () => {},
  includeKokoro = false,
  signal?: AbortSignal,
) {
  const installRoot = voiceDirectory();
  const pendingParts = missingVoiceParts(parts);
  const totalBytes = pendingParts.reduce(
    (bytes, part) => bytes + part.bytes,
    includeKokoro && !hasKokoro() ? kokoroDownloadBytes : 0,
  );
  let downloadedBytes = 0;
  await mkdir(installRoot, { recursive: true, mode: 0o700 });
  const reportBytes = (bytes: number) => {
    downloadedBytes += bytes;
    onProgress(Math.min(0.99, downloadedBytes / totalBytes));
  };
  for (const part of pendingParts)
    await installVoicePart(part, installRoot, reportBytes, signal);
  if (includeKokoro) await installKokoro(installRoot, reportBytes, signal);
  onProgress(1);
}

let voiceInstallation: Promise<void> | undefined;
export function installVoice(
  onProgress?: (fraction: number) => void,
  engine: "kokoro" | "supertonic" = "kokoro",
  signal?: AbortSignal,
): Promise<void> {
  if (!voiceSupported())
    return Promise.reject(
      new Error(
        t("voice.unsupported", {
          platform: `${process.platform}-${process.arch}`,
        }),
      ),
    );
  if (voiceInstallation)
    return voiceInstallation.then(() => {
      signal?.throwIfAborted();
      return installVoice(onProgress, engine, signal);
    });
  const includeKokoro = engine === "kokoro";
  const parts = includeKokoro ? recognitionParts() : voiceParts();
  return (voiceInstallation = installParts(
    parts,
    onProgress,
    includeKokoro,
    signal,
  ).finally(() => (voiceInstallation = undefined)));
}

export const voiceEnginePath = (program: string) =>
  join(voiceDirectory(), "runtime", "bin", executableName(program));
export const voiceModelArguments = (
  dir: string,
  flags: Record<string, string>,
) =>
  Object.entries(flags).map(
    ([flag, file]) => `--${flag}=${join(voiceDirectory(), dir, file)}`,
  );

export function sherpaLibrary() {
  const libraryPath = join(
    voiceDirectory(),
    "runtime",
    "lib",
    process.platform === "win32"
      ? "sherpa-onnx-c-api.dll"
      : `libsherpa-onnx-c-api.${process.platform === "darwin" ? "dylib" : "so"}`,
  );
  return existsSync(libraryPath) ? libraryPath : undefined;
}
