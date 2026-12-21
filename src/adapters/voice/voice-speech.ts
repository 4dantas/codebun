import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t } from "../../i18n/core";
import { spokenLanguage, voiceSetting } from "./voice-settings";
import type { VoiceSettings } from "../../domain/voice";
import {
  hasKokoro,
  kokoroDirectory,
  supertonicInstalled,
  voiceEnginePath,
  voiceInstalled,
  voiceModelArguments,
} from "./voice-installation";
import {
  defaultWorkers,
  findVoiceExecutable,
  runVoiceCommand,
  voiceWorkerThreads,
  type AudioWorkers,
  type ChildProcess,
} from "./voice-process";
import { callSpeechPieces, speechPieces, speakable } from "./voice-speech-text";
import {
  supertonicModelFiles,
  synthesizeKokoro,
  synthesizeWarm,
} from "./voice-speech-worker";
import { wavLoudnessEnvelope } from "./voice-pcm";
import { hasKokoroAudio, verifyInstalledKokoro } from "./kokoro";
import { shapeCallIntonation } from "./voice-intonation";

const supportedSpeechLanguages = new Set(
  "en ko ja ar bg cs da de el es et fi fr hi hr hu id it lt lv nl pl pt ro ru sk sl sv tr uk vi".split(
    " ",
  ),
);

export function playerCommand(file: string): string[] | undefined {
  if (process.platform === "darwin") return ["afplay", file];
  if (process.platform === "win32")
    return [
      "powershell",
      "-NoProfile",
      "-Command",
      `(New-Object Media.SoundPlayer '${file.replaceAll("'", "''")}').PlaySync()`,
    ];
  for (const [name, ...playerArguments] of [
    ["pw-play"],
    ["paplay"],
    ["aplay", "-q"],
    ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet"],
  ])
    if (findVoiceExecutable(name!)) return [name!, ...playerArguments, file];
  return undefined;
}

export interface Speech {
  done: Promise<void>;
  stop(): void;
}

export interface SpeechPiece {
  text: string;
  levels: number[];
  durationMs: number;
  frameMs: number;
}

export interface SpeechOptions extends Partial<Pick<VoiceSettings, "speaker">> {
  onPiece?: (piece: SpeechPiece) => (() => void) | void;
  playAfter?: Promise<void>;
  useCallIntonation?: boolean;
}

const speechLevelFrameMs = 50;

async function readSpeechPiece(
  text: string,
  file: string,
): Promise<SpeechPiece> {
  const wave = await readFile(file).catch(() => undefined);
  const envelope = wave && wavLoudnessEnvelope(wave, speechLevelFrameMs);
  return {
    text,
    ...(envelope ?? { levels: [], durationMs: 0, frameMs: speechLevelFrameMs }),
  };
}

export function speak(
  text: string,
  language: string = spokenLanguage(),
  {
    speaker = voiceSetting("speaker"),
    onPiece,
    playAfter,
    useCallIntonation,
  }: SpeechOptions = {},
  workers = defaultWorkers,
): Speech {
  const activeProcesses = new Set<ChildProcess>();
  const cancelled = Promise.withResolvers<void>();
  let isStopped = false;
  const runTrackedCommand = (argumentsList: string[], timeoutMs?: number) => {
    let spawnedProcess: ChildProcess | undefined;
    return runVoiceCommand(argumentsList, {
      timeoutMs,
      started: (child) => activeProcesses.add((spawnedProcess = child)),
    }).finally(() => activeProcesses.delete(spawnedProcess!));
  };
  const stopPlayback = () => {
    isStopped = true;
    for (const child of activeProcesses) child.kill();
  };
  const done = (async () => {
    const script = speakable(text);
    const pieces = useCallIntonation
      ? callSpeechPieces(script)
      : speechPieces(script);
    if (!pieces.length) return;
    if (!voiceInstalled(language)) throw new Error(t("voice.notInstalled"));
    const directory = await mkdtemp(join(tmpdir(), "codebun-speech-"));
    const synthesisLanguage = supportedSpeechLanguages.has(language)
      ? language
      : "en";
    const synthesize = (index: number) => {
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
        () => isStopped,
        runTrackedCommand,
      ).then(async (usedKokoro) => {
        const file = outputFile;
        if (!usedKokoro && useCallIntonation && !isStopped) {
          const wave = await readFile(file);
          const shaped = shapeCallIntonation(wave, pieces[index]!);
          if (shaped !== wave) await writeFile(file, shaped);
        }
        return file;
      });
      pendingAudio.catch(() => {});
      return pendingAudio;
    };
    let nextAudio: Promise<string> | undefined;
    try {
      nextAudio = synthesize(0);
      for (let index = 0; nextAudio && !isStopped; index++) {
        const file = await nextAudio;
        if (index === 0 && playAfter)
          await Promise.race([playAfter, cancelled.promise]);
        if (isStopped) break;
        nextAudio =
          index + 1 < pieces.length ? synthesize(index + 1) : undefined;
        const player = playerCommand(file);
        if (!player) throw new Error(t("voice.noPlayer"));
        const piece = onPiece && (await readSpeechPiece(pieces[index]!, file));
        if (isStopped) break;
        const finishPiece = piece && onPiece?.(piece);
        if (isStopped) break;
        await runTrackedCommand(player);
        if (!isStopped) finishPiece?.();
      }
    } catch (error) {
      if (!isStopped) throw error;
    } finally {
      stopPlayback();
      await nextAudio?.catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  })();
  return {
    done: Promise.race([done, cancelled.promise]),
    stop() {
      stopPlayback();
      cancelled.resolve();
    },
  };
}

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
