import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t } from "../../i18n/core";
import { spokenLanguage, voiceSetting } from "./voice-settings";
import type { VoiceSettings } from "../../domain/voice";
import { voiceInstalled } from "./voice-installation";
import {
  defaultWorkers,
  findVoiceExecutable,
  runVoiceCommand,
  type ChildProcess,
} from "./voice-process";
import { callSpeechPieces, speechPieces, speakable } from "./voice-speech-text";
import { wavLoudnessEnvelope } from "./voice-pcm";
import { createPieceSynthesizer } from "./speech-synthesis";

export { speechSpeed } from "./speech-synthesis";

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

class SpeechProcesses {
  isStopped = false;
  private readonly active = new Set<ChildProcess>();

  readonly run = (argumentsList: string[], timeoutMs?: number) => {
    let spawnedProcess: ChildProcess | undefined;
    return runVoiceCommand(argumentsList, {
      timeoutMs,
      started: (child) => this.active.add((spawnedProcess = child)),
    }).finally(() => this.active.delete(spawnedProcess!));
  };

  stop() {
    this.isStopped = true;
    for (const child of this.active) child.kill();
  }
}

interface Narration
  extends Pick<SpeechOptions, "onPiece" | "playAfter" | "useCallIntonation"> {
  text: string;
  language: string;
  speaker: number;
  workers: typeof defaultWorkers;
  processes: SpeechProcesses;
  cancelled: Promise<void>;
}

async function playPiece(
  { onPiece, processes }: Narration,
  text: string,
  file: string,
) {
  const player = playerCommand(file);
  if (!player) throw new Error(t("voice.noPlayer"));
  const piece = onPiece && (await readSpeechPiece(text, file));
  if (processes.isStopped) return;
  const finishPiece = piece && onPiece?.(piece);
  if (processes.isStopped) return;
  await processes.run(player);
  if (!processes.isStopped) finishPiece?.();
}

async function playInOrder(
  narration: Narration,
  pieces: string[],
  directory: string,
) {
  const { processes, playAfter, cancelled } = narration;
  const synthesize = createPieceSynthesizer({
    ...narration,
    directory,
    pieces,
    isStopped: () => processes.isStopped,
    runTrackedCommand: processes.run,
  });
  let nextAudio: Promise<string> | undefined;
  try {
    nextAudio = synthesize(0);
    for (let index = 0; nextAudio && !processes.isStopped; index++) {
      const file = await nextAudio;
      if (index === 0 && playAfter)
        await Promise.race([playAfter, cancelled]);
      if (processes.isStopped) break;
      nextAudio =
        index + 1 < pieces.length ? synthesize(index + 1) : undefined;
      await playPiece(narration, pieces[index]!, file);
    }
  } catch (error) {
    if (!processes.isStopped) throw error;
  } finally {
    processes.stop();
    await nextAudio?.catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}

async function narrate(narration: Narration) {
  const script = speakable(narration.text);
  const pieces = narration.useCallIntonation
    ? callSpeechPieces(script)
    : speechPieces(script);
  if (!pieces.length) return;
  if (!voiceInstalled(narration.language))
    throw new Error(t("voice.notInstalled"));
  const directory = await mkdtemp(join(tmpdir(), "codebun-speech-"));
  await playInOrder(narration, pieces, directory);
}

export function speak(
  text: string,
  language: string = spokenLanguage(),
  { speaker = voiceSetting("speaker"), ...playback }: SpeechOptions = {},
  workers = defaultWorkers,
): Speech {
  const processes = new SpeechProcesses();
  const cancelled = Promise.withResolvers<void>();
  const done = narrate({
    ...playback,
    text,
    language,
    speaker,
    workers,
    processes,
    cancelled: cancelled.promise,
  });
  return {
    done: Promise.race([done, cancelled.promise]),
    stop() {
      processes.stop();
      cancelled.resolve();
    },
  };
}
