import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { t } from "../../i18n/core";
import {
  hasKokoro,
  kokoroDirectory,
  supertonicInstalled,
  voiceEnginePath,
  voiceModelArguments,
} from "./voice-installation";
import { voiceWorkerThreads, type AudioWorkers } from "./voice-process";
import {
  supertonicModelFiles,
  synthesizeKokoro,
  synthesizeWarm,
} from "./voice-speech-worker";
import { hasKokoroAudio, verifyInstalledKokoro } from "./kokoro";
import { shapeCallIntonation } from "./voice-intonation";

const supportedSpeechLanguages = new Set(
  "en ko ja ar bg cs da de el es et fi fr hi hr hu id it lt lv nl pl pt ro ru sk sl sv tr uk vi".split(
    " ",
  ),
);

interface SpeechRequest {
  text: string;
  outputFile: string;
  language: string;
  speaker: number;
  speed: number;
}

export function speechSpeed(text: string, isCall = false) {
  const carefulPace = 0.96;
  const questionPace = 1;
  const conversationalPace = 1.05;
  const shortReplyPace = 0.99;
  const measuredPace = 1.02;
  const shortReplyWords = 4;
  if (/\d|\b[A-Z]{2,}\b/u.test(text)) return carefulPace;
  if (/[?…]/u.test(text)) return questionPace;
  if (isCall && text.trim().split(/\s+/).length <= shortReplyWords) return shortReplyPace;
  if (isCall && /[,;:!]/u.test(text)) return measuredPace;
  return conversationalPace;
}

type RunSpeechCommand = (
  argumentsList: string[],
  timeoutMs?: number,
) => Promise<string>;

async function synthesizePiece(
  request: SpeechRequest,
  workers: AudioWorkers,
  isStopped: () => boolean,
  runTrackedCommand: RunSpeechCommand,
) {
  if (isStopped()) return false;
  if (hasKokoro(request.language)) {
    try {
      const file = await synthesizeKokoro(
        kokoroDirectory(),
        {
          text: request.text,
          lang: request.language,
          sid: request.speaker,
          speed: request.speed,
          out: request.outputFile,
        },
        workers,
      );
      if (file && (await hasKokoroAudio(file))) return true;
      if (isStopped()) return false;
      const intact = await verifyInstalledKokoro(kokoroDirectory());
      throw new Error(
        t(intact ? "voice.synthesisFailed" : "voice.downloadCorrupt"),
      );
    } catch (error) {
      if (isStopped() || !supertonicInstalled()) throw error;
    }
  }
  if (!supertonicInstalled()) throw new Error(t("voice.notInstalled"));
  await synthesizeSupertonic(request, workers, isStopped, runTrackedCommand);
  return false;
}

async function synthesizeSupertonic(
  { text, language, speed, speaker, outputFile }: SpeechRequest,
  workers: AudioWorkers,
  isStopped: () => boolean,
  runTrackedCommand: RunSpeechCommand,
) {
  const steps = 8;
  if (isStopped()) return;
  const warmAudio = await synthesizeWarm(
    {
      text,
      lang: language,
      sid: speaker,
      speed,
      steps,
      out: outputFile,
    },
    workers,
  );
  if (warmAudio || isStopped()) return;
  await runTrackedCommand([
    voiceEnginePath("sherpa-onnx-offline-tts"),
    ...voiceModelArguments("tts", supertonicModelFiles),
    `--lang=${language}`,
    `--num-steps=${steps}`,
    `--num-threads=${voiceWorkerThreads}`,
    `--sid=${speaker}`,
    `--speed=${speed}`,
    `--output-filename=${outputFile}`,
    "--",
    text,
  ]);
}

export interface PieceSynthesis {
  directory: string;
  pieces: string[];
  language: string;
  speaker: number;
  useCallIntonation?: boolean;
  workers: AudioWorkers;
  isStopped: () => boolean;
  runTrackedCommand: RunSpeechCommand;
}

async function applyCallIntonation(file: string, text: string) {
  const wave = await readFile(file);
  const shaped = shapeCallIntonation(wave, text);
  if (shaped !== wave) await writeFile(file, shaped);
}

export function createPieceSynthesizer({
  directory,
  pieces,
  language,
  speaker,
  useCallIntonation,
  workers,
  isStopped,
  runTrackedCommand,
}: PieceSynthesis) {
  const synthesisLanguage = supportedSpeechLanguages.has(language)
    ? language
    : "en";
  return (index: number) => {
    const outputFile = join(directory, `${index}.wav`);
    const request = {
      text: pieces[index]!,
      outputFile,
      language: synthesisLanguage,
      speaker,
      speed: speechSpeed(pieces[index]!, useCallIntonation),
    };
    const pendingAudio = synthesizePiece(
      request,
      workers,
      isStopped,
      runTrackedCommand,
    ).then(async (usedKokoro) => {
      if (!usedKokoro && useCallIntonation && !isStopped())
        await applyCallIntonation(outputFile, pieces[index]!);
      return outputFile;
    });
    pendingAudio.catch(() => {});
    return pendingAudio;
  };
}
