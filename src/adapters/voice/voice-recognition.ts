import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { errorMessage } from "../../domain/types";
import { t } from "../../i18n/core";
import { nameProcess } from "../process/process-name";
import type { SpeechPreview } from "./dictation-preview";
import { spokenLanguage } from "./voice-settings";
import {
  sherpaLibrary,
  voiceDirectory,
  voiceEnginePath,
  recognitionInstalled,
  voiceModelArguments,
} from "./voice-installation";
import {
  defaultWorkers,
  encodeCString,
  findVoiceExecutable,
  runVoiceCommand,
  voiceNumberFromEnv,
  voiceWorkerEnvironment,
  voiceWorkerThreads,
  spawnVoiceProcess,
  type AudioWorkers,
} from "./voice-process";

async function findWhisperModelPath() {
  if (process.env.CODEBUN_WHISPER_MODEL)
    return process.env.CODEBUN_WHISPER_MODEL;
  for (const directory of [
    join(homedir(), ".cache/whisper"),
    join(homedir(), ".local/share/whisper"),
    join(homedir(), ".local/share/whisper.cpp/models"),
  ]) {
    const files = await readdir(directory).catch(() => [] as string[]);
    const model = files.filter((file) => /^ggml-.*\.bin$/.test(file)).sort()[0];
    if (model) return join(directory, model);
  }
  return undefined;
}

export const stripNoiseMarkers = (text: string) =>
  text
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function parseRecognition(output: string): SpeechPreview | undefined {
  for (const line of output.trim().split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const speech = JSON.parse(line);
      return {
        text: String(speech.text ?? ""),
        tokens: speech.tokens,
        timestamps: speech.timestamps,
      };
    } catch {}
  }
}

export function recognitionText(output: string) {
  return parseRecognition(output)?.text ?? "";
}

export const recognizerScript = `
await (${nameProcess.toString()})("codebun-stt");
const { dlopen, ptr, read, CString } = require("bun:ffi");
const [libraryPath, threadCount, encoderPath, decoderPath, joinerPath, tokensPath] = process.argv.slice(-6);
const { symbols: sherpa } = dlopen(libraryPath, {
  SherpaOnnxCreateOfflineRecognizer: { args: ["ptr"], returns: "ptr" },
  SherpaOnnxCreateOfflineStream: { args: ["ptr"], returns: "ptr" },
  SherpaOnnxDestroyOfflineStream: { args: ["ptr"], returns: "void" },
  SherpaOnnxAcceptWaveformOffline: { args: ["ptr", "i32", "ptr", "i32"], returns: "void" },
  SherpaOnnxDecodeOfflineStream: { args: ["ptr", "ptr"], returns: "void" },
  SherpaOnnxGetOfflineStreamResultAsJson: { args: ["ptr"], returns: "ptr" },
  SherpaOnnxDestroyOfflineStreamResultJson: { args: ["ptr"], returns: "void" },
  SherpaOnnxReadWave: { args: ["ptr"], returns: "ptr" },
  SherpaOnnxFreeWave: { args: ["ptr"], returns: "void" },
});
const encodeCString = ${encodeCString.toString()};
const recognizerConfig = Buffer.alloc(624);
const configStrings = [[8, encoderPath], [16, decoderPath], [24, joinerPath], [104, tokensPath], [128, "nemo_transducer"]]
  .map(([offset, text]) => {
    const bytes = encodeCString(text);
    recognizerConfig.writeBigUInt64LE(BigInt(ptr(bytes)), offset);
    return bytes;
  });
recognizerConfig.writeInt32LE(Number(threadCount), 112);
const recognizer = sherpa.SherpaOnnxCreateOfflineRecognizer(recognizerConfig);
if (!recognizer) process.exit(1);
for await (const file of console) {
  if (!file) continue;
  let recognitionJson = "";
  const waveform = sherpa.SherpaOnnxReadWave(encodeCString(file));
  if (waveform) {
    const recognitionStream = sherpa.SherpaOnnxCreateOfflineStream(recognizer);
    sherpa.SherpaOnnxAcceptWaveformOffline(recognitionStream, read.i32(waveform, 8), read.ptr(waveform, 0), read.i32(waveform, 12));
    sherpa.SherpaOnnxDecodeOfflineStream(recognizer, recognitionStream);
    const resultPointer = sherpa.SherpaOnnxGetOfflineStreamResultAsJson(recognitionStream);
    recognitionJson = new CString(resultPointer).toString();
    sherpa.SherpaOnnxDestroyOfflineStreamResultJson(resultPointer);
    sherpa.SherpaOnnxDestroyOfflineStream(recognitionStream);
    sherpa.SherpaOnnxFreeWave(waveform);
  }
  console.log(recognitionJson);
}
`;

export function recognizerCommand(): string[] | undefined {
  const libraryPath = sherpaLibrary();
  if (!libraryPath) return undefined;
  return [
    process.execPath,
    "-e",
    recognizerScript,
    libraryPath,
    String(voiceWorkerThreads),
    ...[
      "encoder.int8.onnx",
      "decoder.int8.onnx",
      "joiner.int8.onnx",
      "tokens.txt",
    ].map((file) => join(voiceDirectory(), "stt", file)),
  ];
}

function scheduleRecognizerUnload(
  recognizer: NonNullable<AudioWorkers["recognizer"]>,
  workers: AudioWorkers,
) {
  clearTimeout(recognizer.idleTimer);
  if (recognizer.isHeld) return;
  recognizer.idleTimer = setTimeout(
    () => stopRecognition(workers),
    voiceNumberFromEnv("CODEBUN_STT_IDLE_MS", 30_000),
  );
  recognizer.idleTimer.unref();
}

export function stopRecognition(workers = defaultWorkers) {
  const recognizer = workers.recognizer;
  workers.recognizer = undefined;
  clearTimeout(recognizer?.idleTimer);
  recognizer?.child.kill();
}

export function warmRecognition(
  commandArguments = recognizerCommand(),
  hold = false,
  workers = defaultWorkers,
) {
  if (!commandArguments) return;
  if (!workers.recognizer) {
    const child = spawnVoiceProcess(
      commandArguments[0]!,
      commandArguments.slice(1),
      {
        stdio: ["pipe", "pipe", "ignore"],
        argv0: "codebun-stt",
        env: voiceWorkerEnvironment(),
      },
    );
    const recognizer: NonNullable<AudioWorkers["recognizer"]> =
      (workers.recognizer = { child, pendingReplies: [] });
    const rejectPendingRecognition = () => {
      if (workers.recognizer === recognizer) stopRecognition(workers);
      for (const reply of recognizer.pendingReplies.splice(0))
        reply.reject(new Error("recognizer gone"));
    };
    child.on("error", rejectPendingRecognition);
    child.on("close", rejectPendingRecognition);
    child.stdin!.on("error", () => {});
    createInterface({ input: child.stdout! }).on("line", (line) =>
      recognizer.pendingReplies.shift()?.resolve(line),
    );
    child.unref();
    for (const pipe of [child.stdin, child.stdout])
      (pipe as { unref?: () => void } | null)?.unref?.();
  }
  if (hold) workers.recognizer.isHeld = true;
  scheduleRecognizerUnload(workers.recognizer, workers);
}

async function recognizeWarm(file: string, workers: AudioWorkers) {
  const recognizer = workers.recognizer;
  if (!recognizer || file.includes("\n")) return undefined;
  const reply = Promise.withResolvers<string>();
  recognizer.pendingReplies.push(reply);
  recognizer.child.stdin!.write(`${file}\n`);
  scheduleRecognizerUnload(recognizer, workers);
  const line = await reply.promise.catch(() => "");
  if (line.startsWith("{")) return parseRecognition(line) ?? { text: "" };
}

export async function previewSpeech(file: string, workers: AudioWorkers) {
  const speech = await recognizeWarm(file, workers);
  if (speech) return { ...speech, text: stripNoiseMarkers(speech.text) };
}

export const managedRecognition = () =>
  !process.env.CODEBUN_STT_COMMAND &&
  process.env.CODEBUN_STT !== "openai" &&
  recognitionInstalled();

export async function transcribe(
  file: string,
  spoken = spokenLanguage(),
  workers = defaultWorkers,
): Promise<string> {
  const language = process.env.CODEBUN_STT_LANG || spoken;
  const customCommand = process.env.CODEBUN_STT_COMMAND;
  if (!customCommand && process.env.CODEBUN_STT === "openai")
    return transcribeWithOpenAi(file, language);
  try {
    if (customCommand) return await transcribeWithCommand(file, customCommand);
    if (recognitionInstalled()) return await transcribeWithSherpa(file, workers);
    return await transcribeWithWhisper(file, language);
  } catch (error) {
    throw new Error(t("voice.transcriptionFailed", { detail: errorMessage(error) }), { cause: error });
  }
}

async function transcribeWithCommand(file: string, customCommand: string) {
  const quotedFile = `'${file.replaceAll("'", `'\\''`)}'`;
  return stripNoiseMarkers(
    await runVoiceCommand(
      [
        customCommand.includes("{file}")
          ? customCommand.replaceAll("{file}", quotedFile)
          : `${customCommand} ${quotedFile}`,
      ],
      { shell: true },
    ),
  );
}

async function transcribeWithOpenAi(file: string, language: string) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error(t("voice.openaiKey"));
  const transcriptionForm = new FormData();
  transcriptionForm.append(
    "model",
    process.env.CODEBUN_STT_MODEL || "gpt-4o-mini-transcribe",
  );
  if (language !== "auto") transcriptionForm.append("language", language);
  transcriptionForm.append(
    "file",
    new Blob([await readFile(file)], { type: "audio/wav" }),
    "audio.wav",
  );
  const response = await fetch(
    `${process.env.OPENAI_BASE_URL || "https://api.openai.com/v1"}/audio/transcriptions`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      body: transcriptionForm,
    },
  );
  if (!response.ok)
    throw new Error(
      t("voice.transcriptionFailed", {
        detail: `${response.status} ${(await response.text()).slice(0, 200)}`,
      }),
    );
  return stripNoiseMarkers(
    ((await response.json()) as { text?: string }).text ?? "",
  );
}

async function transcribeWithSherpa(file: string, workers: AudioWorkers) {
  const speech = await recognizeWarm(file, workers);
  if (speech) return stripNoiseMarkers(speech.text);
  return stripNoiseMarkers(
    recognitionText(
      await runVoiceCommand([
        voiceEnginePath("sherpa-onnx-offline"),
        ...voiceModelArguments("stt", {
          tokens: "tokens.txt",
          encoder: "encoder.int8.onnx",
          decoder: "decoder.int8.onnx",
          joiner: "joiner.int8.onnx",
        }),
        "--model-type=nemo_transducer",
        `--num-threads=${voiceWorkerThreads}`,
        file,
      ]),
    ),
  );
}

async function transcribeWithWhisper(file: string, language: string) {
  const whisperExecutable =
    findVoiceExecutable("whisper-cli") || findVoiceExecutable("whisper-cpp");
  const whisperModelPath = whisperExecutable
    ? await findWhisperModelPath()
    : undefined;
  if (!whisperExecutable || !whisperModelPath)
    throw new Error(t("voice.notInstalled"));
  return stripNoiseMarkers(
    await runVoiceCommand([
      whisperExecutable,
      "-m",
      whisperModelPath,
      "-f",
      file,
      "-l",
      language,
      "-nt",
      "-np",
    ]),
  );
}
