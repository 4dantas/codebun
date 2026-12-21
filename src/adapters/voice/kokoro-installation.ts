import {
  appendFile,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { t } from "../../i18n/core";
import assets from "./kokoro-assets.json";
import {
  hasKokoroAudio,
  kokoroInstalled,
  kokoroVersion,
  sherpaMetadata,
} from "./kokoro";
import { downloadVoiceFile } from "./voice-download";
import { runVoiceCommand, type AudioWorkers } from "./voice-process";
import { stopSpeechEngine, synthesizeKokoro } from "./voice-speech-worker";

const verificationTimeoutMs = 60_000;
const modelRepository =
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX";
const phonemizer = {
  url: "https://registry.npmjs.org/@echogarden/espeak-ng-emscripten/-/espeak-ng-emscripten-0.3.5.tgz",
  bytes: 12528264,
  sha256: "6b0bac048e123de9a690e3fe79346ed377c18797e9b09c3e0d8761a3ac00abe6",
};
export const kokoroDownloadBytes = assets.voices.reduce(
  (sum, voice) => sum + voice.bytes,
  assets.model.bytes + phonemizer.bytes,
);

async function downloadKokoro(
  directory: string,
  reportBytes: (bytes: number) => void,
  signal?: AbortSignal,
) {
  const download = (asset: typeof assets.model, path: string) =>
    downloadVoiceFile(
      {
        ...asset,
        url: modelRepository + "/resolve/" + assets.revision + "/" + asset.path,
        maxBytes: asset.bytes,
      },
      path,
      reportBytes,
      { signal },
    );
  const model = join(directory, "model.onnx");
  await download(assets.model, model);
  await appendFile(model, sherpaMetadata);
  await writeFile(join(directory, "tokens.txt"), assets.tokens);
  const speakerFile = join(directory, "speaker.bin");
  for (const voice of assets.voices) {
    await download(voice, speakerFile);
    await appendFile(
      join(directory, "voices.bin"),
      await readFile(speakerFile),
    );
    await rm(speakerFile);
  }
  const archive = join(directory, "phonemizer.tgz");
  await downloadVoiceFile(
    { ...phonemizer, maxBytes: phonemizer.bytes },
    archive,
    reportBytes,
    { signal },
  );
  await runVoiceCommand([
    "tar",
    "-xzf",
    archive,
    "-C",
    directory,
    "--strip-components=1",
  ]);
  await rm(archive);
  await writeFile(
    join(directory, "NOTICE"),
    [
      "Kokoro 82M v1.0 INT8 by hexgrad and ONNX Community, Apache-2.0",
      modelRepository + "/tree/" + assets.revision,
      "Sherpa metadata added, voice styles concatenated, vocabulary from https://huggingface.co/hexgrad/Kokoro-82M",
      "https://www.apache.org/licenses/LICENSE-2.0",
      "eSpeak NG Emscripten 0.3.5, GPL-3.0, see COPYING and README.md",
      "https://github.com/echogarden-project/espeak-ng-emscripten",
    ].join("\n"),
  );
}

async function verifyKokoro(directory: string, signal?: AbortSignal) {
  const workers: AudioWorkers = {};
  const output = join(directory, "sample.wav");
  const cancel = () => workers.speech?.child.kill();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const file = await synthesizeKokoro(
      directory,
      {
        text: "Olá!",
        lang: "pt",
        sid: 5,
        speed: 1,
        out: output,
        timeoutMs: verificationTimeoutMs,
      },
      workers,
    );
    signal?.throwIfAborted();
    if (!file || !(await hasKokoroAudio(file)))
      throw new Error(t("voice.synthesisFailed"));
    await rm(output);
    await writeFile(join(directory, "ready"), assets.revision);
    if (!kokoroInstalled(directory))
      throw new Error(t("voice.downloadCorrupt"));
  } finally {
    signal?.removeEventListener("abort", cancel);
    const child = workers.speech?.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = new Promise<void>((resolve) =>
        child.once("close", () => resolve()),
      );
      child.ref();
      stopSpeechEngine(workers);
      await stopped;
    }
  }
}

export async function installKokoro(
  root: string,
  reportBytes: (bytes: number) => void,
  signal?: AbortSignal,
) {
  const destination = join(root, kokoroVersion);
  if (kokoroInstalled(destination)) return;
  const staging = await mkdtemp(join(root, ".kokoro-"));
  try {
    await downloadKokoro(staging, reportBytes, signal);
    await verifyKokoro(staging, signal);
    signal?.throwIfAborted();
    if (!kokoroInstalled(destination)) {
      await rm(destination, { recursive: true, force: true });
      await rename(staging, destination);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
