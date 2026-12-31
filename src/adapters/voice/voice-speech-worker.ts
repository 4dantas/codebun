import {
  kokoroModelFiles,
  kokoroSpeakerId,
  phonemizerChecksum,
} from "./kokoro";
import { kokoroPhonemes } from "./kokoro-phonemes";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { nameProcess } from "../process/process-name";
import {
  sherpaLibrary,
  voiceDirectory,
  supertonicInstalled,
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
const [libraryPath, threadCount, kokoroRoot, ...modelFiles] = process.argv.slice(1);
async function loadPhonemizer(directory) {
  const { pathToFileURL } = require("node:url");
  const { join } = require("node:path");
  const modulePath = join(directory, "espeak-ng.js");
  const checksum = new Bun.CryptoHasher("sha256").update(await Bun.file(modulePath).arrayBuffer());
  if (checksum.digest("hex") !== "${phonemizerChecksum}") process.exit(1);
  const createModule = (await import(pathToFileURL(modulePath).href)).default;
  return (${kokoroPhonemes.toString()})(await createModule());
}
const phonemize = kokoroRoot ? await loadPhonemizer(kokoroRoot) : undefined;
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
  const modelOffset = kokoroRoot ? 128 : 368;
  if (kokoroRoot) config.writeFloatLE(1, modelOffset + 32);
  let offset = 456;
  for (const [index, path] of encodedPaths.entries()) {
    config.writeBigUInt64LE(BigInt(ptr(config, offset)), modelOffset + index * 8);
    offset += path.length;
  }
  config.writeInt32LE(Number(threadCount), 56);
  config.writeInt32LE(maxNumSentences, 432);
  config.writeFloatLE(silenceScale, 448);
  return sherpa.SherpaOnnxCreateOfflineTts(config);
}

function synthesize(tts, { text, lang, sid: speakerId, speed, steps, out: outputFile }) {
  const sentences = phonemize?.(text, lang);
  if (sentences && !sentences.length) return "";
  const generationBytes = 104;
  const config = sentences
    ? Buffer.concat([Buffer.alloc(generationBytes), Buffer.from(new Int32Array(sentences.map(sentence => sentence.length)).buffer), Buffer.from(new Int32Array(sentences.flat()).buffer)])
    : Buffer.concat([Buffer.alloc(generationBytes), encodeCString(JSON.stringify({ lang }))]);
  if (sentences) {
    config.writeBigUInt64LE(BigInt(ptr(config, generationBytes + sentences.length * 4)), 56);
    config.writeBigUInt64LE(BigInt(ptr(config, generationBytes)), 64);
    config.writeInt32LE(sentences.length, 72);
  } else {
    config.writeBigUInt64LE(BigInt(ptr(config, generationBytes)), 48);
  }
  config.writeFloatLE(silenceScale, 0);
  config.writeFloatLE(speed, 4);
  config.writeInt32LE(speakerId, 8);
  config.writeInt32LE(steps, 40);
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

function startSpeechEngine(workers: AudioWorkers, kokoroRoot?: string) {
  const libraryPath = sherpaLibrary();
  if (!libraryPath || (!kokoroRoot && !supertonicInstalled())) return;
  const modelFiles = kokoroRoot
    ? kokoroModelFiles
    : Object.values(supertonicModelFiles);
  const directory = kokoroRoot ?? join(voiceDirectory(), "tts");
  const child = spawnVoiceProcess(
    process.execPath,
    [
      "-e",
      speechEngineScript,
      libraryPath,
      String(voiceWorkerThreads),
      kokoroRoot ?? "",
      ...modelFiles.map((file) => join(directory, file)),
    ],
    {
      stdio: ["pipe", "pipe", "ignore"],
      argv0: "codebun-tts",
      env: voiceWorkerEnvironment(),
    },
  );
  const speechWorker: NonNullable<AudioWorkers["speech"]> = (workers.speech =
    { child, kokoroRoot, pendingReplies: [] });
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
  return speechWorker;
}

export function warmSpeech(
  hold = false,
  workers = defaultWorkers,
  kokoroRoot?: string,
) {
  if (workers.speech && workers.speech.kokoroRoot !== kokoroRoot) {
    hold ||= !!workers.speech.isHeld;
    stopSpeechEngine(workers);
  }
  const speechWorker = workers.speech ?? startSpeechEngine(workers, kokoroRoot);
  if (!speechWorker) return;
  if (hold) speechWorker.isHeld = true;
  scheduleSpeechUnload(speechWorker, workers);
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
  timeoutMs?: number;
  out: string;
}

export function synthesizeKokoro(
  directory: string,
  request: Omit<SpeechRequest, "steps">,
  workers: AudioWorkers,
) {
  const sid = kokoroSpeakerId(request.lang, request.sid);
  if (sid === undefined || sid < 0) return;
  warmSpeech(false, workers, directory);
  return synthesizeWarm({ ...request, sid, steps: 0 }, workers, directory);
}

function isSendableSpeechRequest({ text, out, sid, speed }: SpeechRequest) {
  return (
    !/[\r\n\0]/.test(text) &&
    !/[\r\n]/.test(out) &&
    Number.isInteger(sid) &&
    Number.isFinite(speed)
  );
}

export async function synthesizeWarm(
  request: SpeechRequest,
  workers: AudioWorkers,
  kokoroRoot?: string,
) {
  const speechWorker = workers.speech;
  if (
    !speechWorker ||
    speechWorker.kokoroRoot !== kokoroRoot ||
    !isSendableSpeechRequest(request)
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
    request.timeoutMs ?? voiceNumberFromEnv("CODEBUN_TTS_TIMEOUT_MS", 15_000),
  );
  const outputFile = await reply.promise.finally(() => clearTimeout(timer));
  return outputFile === request.out ? outputFile : undefined;
}
