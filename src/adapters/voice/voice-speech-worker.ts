import { createInterface } from "node:readline";
import { join } from "node:path";
import { nameProcess } from "../process/process-name";
import {
  sherpaLibrary,
  voiceDirectory,
  voiceInstalled,
} from "./voice-installation";
import {
  defaultWorkers,
  encodeCString,
  voiceNumberFromEnv,
  voiceWorkerEnvironment,
  voiceWorkerThreads,
  spawnVoiceProcess,
  type AudioWorkers,
} from "./voice-process";

export const supertonicModelFiles = {
  "supertonic-duration-predictor": "duration_predictor.int8.onnx",
  "supertonic-text-encoder": "text_encoder.int8.onnx",
  "supertonic-vector-estimator": "vector_estimator.int8.onnx",
  "supertonic-vocoder": "vocoder.int8.onnx",
  "supertonic-tts-json": "tts.json",
  "supertonic-unicode-indexer": "unicode_indexer.bin",
  "supertonic-voice-style": "voice.bin",
};

export const speechEngineScript = `
await (${nameProcess.toString()})("codebun-tts");
const { dlopen, ptr, read } = require("bun:ffi");
const { createInterface } = require("node:readline");
const [libraryPath, threadCount, ...modelFiles] = process.argv.slice(-9);
const library = dlopen(libraryPath, {
  SherpaOnnxCreateOfflineTts: { args: ["ptr"], returns: "ptr" },
  SherpaOnnxDestroyOfflineTts: { args: ["ptr"], returns: "void" },
  SherpaOnnxOfflineTtsGenerateWithConfig: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "ptr" },
  SherpaOnnxDestroyOfflineTtsGeneratedAudio: { args: ["ptr"], returns: "void" },
  SherpaOnnxWriteWave: { args: ["ptr", "i32", "i32", "ptr"], returns: "i32" },
});
const sherpa = library.symbols;
const encodeCString = ${encodeCString.toString()};
const silenceScale = 0.2;
const maxNumSentences = 1;
function createSpeechSynthesizer() {
  const encodedPaths = modelFiles.map(encodeCString);
  const config = Buffer.concat([Buffer.alloc(456), ...encodedPaths]);
  let offset = 456;
  for (const [index, path] of encodedPaths.entries()) {
    config.writeBigUInt64LE(BigInt(ptr(config, offset)), 368 + index * 8);
    offset += path.length;
  }
  config.writeInt32LE(Number(threadCount), 56);
  config.writeInt32LE(maxNumSentences, 432);
  config.writeFloatLE(silenceScale, 448);
  return sherpa.SherpaOnnxCreateOfflineTts(config);
}

function synthesize(tts, { text, lang, sid: speakerId, speed, steps, out: outputFile }) {
  const config = Buffer.concat([Buffer.alloc(104), encodeCString(JSON.stringify({ lang }))]);
  config.writeFloatLE(silenceScale, 0);
  config.writeFloatLE(speed, 4);
  config.writeInt32LE(speakerId, 8);
  config.writeInt32LE(steps, 40);
  config.writeBigUInt64LE(BigInt(ptr(config, 104)), 48);
  const audio = sherpa.SherpaOnnxOfflineTtsGenerateWithConfig(tts, encodeCString(text), config, null, null);
  if (!audio) return "";
  try {
    const count = read.i32(audio, 8);
    return count > 0 && sherpa.SherpaOnnxWriteWave(read.ptr(audio, 0), count, read.i32(audio, 12), encodeCString(outputFile))
      ? outputFile : "";
  } finally {
    sherpa.SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio);
  }
}

const tts = createSpeechSynthesizer();
if (!tts) process.exit(1);
try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let outputFile = "";
    try { outputFile = synthesize(tts, JSON.parse(line)); } catch {}
    console.log(outputFile);
  }
} finally {
  sherpa.SherpaOnnxDestroyOfflineTts(tts);
  library.close();
}
`;

function scheduleSpeechUnload(
  speechWorker: NonNullable<AudioWorkers["speech"]>,
  workers: AudioWorkers,
) {
  clearTimeout(speechWorker.idleTimer);
  if (
    workers.speech !== speechWorker ||
    speechWorker.isHeld ||
    speechWorker.pendingReplies.length
  )
    return;
  speechWorker.idleTimer = setTimeout(
    () => stopSpeechEngine(workers),
    voiceNumberFromEnv("CODEBUN_TTS_IDLE_MS", 30_000),
  );
  speechWorker.idleTimer.unref();
}

export function warmSpeech(hold = false, workers = defaultWorkers) {
  if (!workers.speech) {
    const libraryPath = sherpaLibrary();
    if (!libraryPath || !voiceInstalled()) return;
    const child = spawnVoiceProcess(
      process.execPath,
      [
        "-e",
        speechEngineScript,
        libraryPath,
        String(voiceWorkerThreads),
        ...Object.values(supertonicModelFiles).map((file) =>
          join(voiceDirectory(), "tts", file),
        ),
      ],
      {
        stdio: ["pipe", "pipe", "ignore"],
        argv0: "codebun-tts",
        env: voiceWorkerEnvironment(),
      },
    );
    const speechWorker: NonNullable<AudioWorkers["speech"]> = (workers.speech =
      { child, pendingReplies: [] });
    const finishPendingSpeechRequests = () => {
      if (workers.speech === speechWorker) workers.speech = undefined;
      clearTimeout(speechWorker.idleTimer);
      for (const reply of speechWorker.pendingReplies.splice(0))
        reply.resolve("");
    };
    child.on("error", finishPendingSpeechRequests);
    child.on("close", finishPendingSpeechRequests);
    child.stdin!.on("error", () => {});
    const output = child.stdout! as NodeJS.ReadableStream & {
      ref?: () => void;
      unref?: () => void;
    };
    createInterface({ input: output, crlfDelay: Infinity }).on(
      "line",
      (line) => {
        speechWorker.pendingReplies.shift()?.resolve(line);
        if (!speechWorker.pendingReplies.length) output.unref?.();
        scheduleSpeechUnload(speechWorker, workers);
      },
    );
    child.unref();
    (child.stdin as { unref?: () => void }).unref?.();
    output.unref?.();
  }
  if (hold) workers.speech.isHeld = true;
  scheduleSpeechUnload(workers.speech, workers);
}

export function stopSpeechEngine(workers = defaultWorkers) {
  const speechWorker = workers.speech;
  if (!speechWorker) return;
  workers.speech = undefined;
  clearTimeout(speechWorker.idleTimer);
  speechWorker.child.stdin!.end();
}

interface SpeechRequest {
  text: string;
  lang: string;
  sid: number;
  speed: number;
  steps: number;
  out: string;
}

export async function synthesizeWarm(
  request: SpeechRequest,
  workers: AudioWorkers,
) {
  const speechWorker = workers.speech;
  if (
    !speechWorker ||
    /[\r\n\0]/.test(request.text) ||
    /[\r\n]/.test(request.out) ||
    !Number.isInteger(request.sid) ||
    !Number.isFinite(request.speed)
  )
    return undefined;
  const reply = Promise.withResolvers<string>();
  speechWorker.pendingReplies.push(reply);
  (speechWorker.child.stdout as { ref?: () => void }).ref?.();
  clearTimeout(speechWorker.idleTimer);
  speechWorker.child.stdin!.write(`${JSON.stringify(request)}\n`);
  const timer = setTimeout(
    () => {
      if (workers.speech === speechWorker) workers.speech = undefined;
      speechWorker.child.kill();
    },
    voiceNumberFromEnv("CODEBUN_TTS_TIMEOUT_MS", 15_000),
  );
  const outputFile = await reply.promise.finally(() => clearTimeout(timer));
  return outputFile === request.out ? outputFile : undefined;
}
