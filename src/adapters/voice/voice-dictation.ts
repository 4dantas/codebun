import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t } from "../../i18n/core";
import { namedTool } from "../process/process-name";
import { DictationPreview } from "./dictation-preview";
import { voiceSetting } from "./voice-settings";
import type { VoiceSettings } from "../../domain/voice";
import {
  defaultWorkers,
  findVoiceExecutable,
  voiceNumberFromEnv,
  spawnVoiceProcess,
  type AudioWorkers,
  type ChildProcess,
} from "./voice-process";
import {
  managedRecognition,
  previewSpeech,
  transcribe,
  warmRecognition,
} from "./voice-recognition";
import {
  PCM_FRAME_BYTES,
  PCM_FRAME_MS,
  PCM_SAMPLE_RATE,
  Segmenter,
  loudness,
  recognitionAudio,
  wav,
} from "./voice-pcm";

export function recorderCommands(): string[][] {
  const rate = String(PCM_SAMPLE_RATE);
  const isMac = process.platform === "darwin";
  return [
    [
      "pw-record",
      "--rate",
      rate,
      "--channels",
      "1",
      "--format",
      "s16",
      "--raw",
      "-",
    ],
    ["parecord", "--raw", "--rate", rate, "--channels", "1", "--format=s16le"],
    ...(!isMac && process.platform !== "win32"
      ? [
          [
            "ffmpeg",
            "-loglevel",
            "error",
            "-f",
            "pulse",
            "-i",
            "default",
            "-ar",
            rate,
            "-ac",
            "1",
            "-f",
            "s16le",
            "-",
          ],
        ]
      : []),
    ["arecord", "-q", "-f", "S16_LE", "-r", rate, "-c", "1", "-t", "raw"],
    [
      "rec",
      "-q",
      "-r",
      rate,
      "-c",
      "1",
      "-b",
      "16",
      "-e",
      "signed-integer",
      "-t",
      "raw",
      "-",
    ],
    ...(!isMac
      ? []
      : [
          [
            "ffmpeg",
            "-loglevel",
            "error",
            "-f",
            "avfoundation",
            "-i",
            ":default",
            "-ar",
            rate,
            "-ac",
            "1",
            "-f",
            "s16le",
            "-",
          ],
        ]),
  ].filter(([name]) => findVoiceExecutable(name!));
}

export interface DictationOptions {
  onLevel?: (level: number) => void;
  onSpeech?: () => void;
  onListeningPause?: () => void;
  onSpeechResumed?: () => void;
  allowHesitation?: boolean;
  untilSilence?: boolean;
  onRecorded?: () => void;
  hold?: boolean;
  onPiece?: (text: string) => void;
  onPreview?: (text: string) => void;
}

export interface Dictation {
  stop(): Promise<string>;
  cancel(): void;
  text: Promise<string>;
}

const maxRecordingBytes = PCM_SAMPLE_RATE * 2 * 600;
const minimumPieceSilenceMs = 400;
const callPieceSeconds = 1.5;
const minimumCallPieceBytes = PCM_SAMPLE_RATE * 2 * callPieceSeconds;
const minimumPieceBytes = () =>
  PCM_SAMPLE_RATE * 2 * voiceNumberFromEnv(
    "CODEBUN_STT_MIN_CHUNK_SECONDS",
    voiceNumberFromEnv("CODEBUN_STT_PIECE_S", 4),
  );

const previewIntervalMs = 600;
const previewIntervalBytes = (previewIntervalMs / PCM_FRAME_MS) * PCM_FRAME_BYTES;
const previewWindowSeconds = 8;
const pcmBytesPerSecond = PCM_SAMPLE_RATE * 2;
const previewWindowBytes = pcmBytesPerSecond * previewWindowSeconds;

export function endsInHesitation(text: string) {
  return /(?:…|\.{3}|(?:^|\s)(?:h+m+|u+h+|u+m{2,}|tipo|por exemplo|eu queria|deixa eu ver|como é que|i mean|let me think|for example)[,.]?)\s*$/iu.test(text);
}

function recentAudio(frames: Buffer[]) {
  let start = frames.length;
  let bytes = 0;
  while (start > 0 && bytes < previewWindowBytes)
    bytes += frames[--start]!.length;
  return Buffer.concat(frames.slice(start)).subarray(-previewWindowBytes);
}

async function withRecognitionWave<Transcript>(
  pcm: Buffer,
  recognize: (file: string) => Promise<Transcript>,
) {
  const directory = await mkdtemp(join(tmpdir(), "codebun-voice-"));
  try {
    const file = join(directory, "audio.wav");
    await writeFile(file, wav(recognitionAudio(pcm)), { mode: 0o600 });
    return await recognize(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function waitForRecorderSamples(
  recorder: ChildProcess,
  reportError: (message: string) => void,
) {
  return new Promise<boolean>((resolve) => {
    const finishProbe = (hasSamples: boolean) => {
      clearTimeout(probeTimeout);
      recorder.stdout!.off("readable", checkSamples);
      recorder.off("close", closeProbe);
      resolve(hasSamples);
    };
    const checkSamples = () => finishProbe(recorder.stdout!.readableLength > 0);
    const closeProbe = () => finishProbe(false);
    const probeTimeout = setTimeout(closeProbe, 2000);
    recorder.stdout!.once("readable", checkSamples);
    recorder.once("close", closeProbe);
    recorder.once("error", (error) => {
      reportError(error.message);
      finishProbe(false);
    });
  });
}

async function openRecorder() {
  const commands = recorderCommands();
  let detail = "";
  for (const [executableName, ...argumentsList] of commands) {
    const { cmd, argv0 } = namedTool("codebun-record", [
      executableName!,
      ...argumentsList,
    ]);
    const recorder = spawnVoiceProcess(cmd[0]!, cmd.slice(1), {
      argv0,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let diagnostics = "";
    recorder.stderr!.on("data", (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-1000);
    });
    const hasSamples = await waitForRecorderSamples(recorder, (message) => {
      diagnostics = message;
    });
    if (hasSamples && recorder.exitCode === null) return recorder;
    recorder.kill();
    detail = `${executableName}: ${diagnostics.trim().split("\n").at(-1) || t("voice.noSamples")}`;
  }
  throw new Error(
    commands.length
      ? t("voice.captureFailed", { detail })
      : t("voice.noRecorder"),
  );
}

type DictationSettings = Pick<VoiceSettings, "sensitivity" | "silenceMs"> & {
  language: string;
};

export async function startDictation(
  options: DictationOptions = {},
  settings?: DictationSettings,
  workers = defaultWorkers,
  isCaptureCurrent = () => true,
): Promise<Dictation> {
  const recorder = await openRecorder();
  if (!isCaptureCurrent()) {
    recorder.kill();
    throw new Error(t("core.sessionClosing"));
  }
  if (managedRecognition()) warmRecognition(undefined, options.hold, workers);
  const recording = new DictationRecording(
    recorder,
    options,
    settings,
    workers,
  );
  return {
    text: recording.text,
    stop: () => {
      recording.finish(true);
      return recording.text;
    },
    cancel: () => recording.finish(false),
  };
}

const microphoneTimeoutMs = 5000;

class DictationRecording {
  private readonly segmenter: Segmenter;
  private readonly speechThreshold: number;
  private pieceTranscripts: Promise<string>[] = [];
  private deliveredPieceCount = 0;
  private pieceDelivery = Promise.resolve();
  private quietFrames = 0;
  private hasSpeechInPiece = false;
  private recordedBytes = 0;
  private lastPreviewBytes = 0;
  private isPreviewPending = false;
  private dictationPreview = new DictationPreview();
  private dictationResult = Promise.withResolvers<string>();
  private pendingFrames: Buffer[] = [];
  private pendingBytes = 0;
  private partialFrame: Buffer = Buffer.alloc(0);
  private peakLevel = 0;
  private lastLevelReport = 0;
  private isRecordingFinished = false;
  private acknowledgement: "available" | "playing" | "finished" = "available";
  private stallTimer: ReturnType<typeof setTimeout>;

  constructor(
    private readonly recorder: ChildProcess,
    private readonly options: DictationOptions,
    private readonly settings: DictationSettings | undefined,
    private readonly workers: AudioWorkers,
  ) {
    this.segmenter = new Segmenter(settings?.sensitivity, settings?.silenceMs);
    this.speechThreshold = settings?.sensitivity ?? voiceSetting("sensitivity");
    this.dictationResult.promise.catch(() => {});
    this.stallTimer = setTimeout(
      () => this.failRecording(),
      microphoneTimeoutMs,
    );
    recorder.stdout!.on("data", (chunk: Buffer) =>
      this.acceptAudioChunk(chunk),
    );
    recorder.once("error", () => this.failRecording());
    recorder.once("close", () => this.failRecording());
  }

  get text() {
    return this.dictationResult.promise;
  }

  private stopRecorder() {
    this.isRecordingFinished = true;
    clearTimeout(this.stallTimer);
    this.recorder.kill();
    this.options.onLevel?.(0);
  }

  private clearPendingSamples() {
    this.pendingFrames = [];
    this.partialFrame = Buffer.alloc(0);
  }

  private failRecording() {
    if (this.isRecordingFinished) return;
    this.stopRecorder();
    this.clearPendingSamples();
    this.dictationResult.reject(new Error(t("voice.noMicrophone")));
  }

  finish(shouldTranscribe: boolean) {
    if (this.isRecordingFinished) return;
    this.stopRecorder();
    if (!shouldTranscribe) {
      this.clearPendingSamples();
      return this.dictationResult.resolve("");
    }
    const pcm = Buffer.concat([
      ...this.pendingFrames,
      this.partialFrame.subarray(
        0,
        this.partialFrame.length - (this.partialFrame.length % 2),
      ),
    ]);
    this.clearPendingSamples();
    const hasAudibleTail = pcm.length > 0 && loudness(pcm) > 0;
    if (
      (!hasAudibleTail && !this.pieceTranscripts.length) ||
      (this.options.untilSilence && !this.segmenter.heard)
    )
      return this.dictationResult.resolve("");
    this.options.onRecorded?.();
    if (hasAudibleTail) this.pieceTranscripts.push(this.transcribeAudio(pcm));
    this.dictationResult.resolve(
      Promise.all(this.pieceTranscripts.slice(this.deliveredPieceCount)).then(
        (texts) => texts.filter(Boolean).join(" "),
      ),
    );
  }

  private transcribeAudio(pcm: Buffer) {
    return withRecognitionWave(pcm, (file) =>
      transcribe(file, this.settings?.language, this.workers),
    );
  }

  private previewPendingSpeech() {
    const { onPreview } = this.options;
    const speechEnd = this.recordedBytes - this.quietFrames * PCM_FRAME_BYTES;
    if (
      !onPreview ||
      this.isPreviewPending ||
      !this.hasSpeechInPiece ||
      !this.segmenter.heard ||
      speechEnd - this.lastPreviewBytes < previewIntervalBytes ||
      this.deliveredPieceCount !== this.pieceTranscripts.length ||
      !managedRecognition()
    )
      return;
    this.lastPreviewBytes = speechEnd;
    if (!this.workers.recognizer)
      warmRecognition(undefined, this.options.hold, this.workers);
    if (!this.workers.recognizer) return;
    const pieceIndex = this.pieceTranscripts.length;
    const audio = recentAudio(this.pendingFrames);
    const window = {
      start: (this.pendingBytes - audio.length) / pcmBytesPerSecond,
      end: this.pendingBytes / pcmBytesPerSecond,
    };
    this.isPreviewPending = true;
    void withRecognitionWave(audio, (file) =>
      previewSpeech(file, this.workers),
    )
      .catch(() => undefined)
      .then((speech) => {
        this.isPreviewPending = false;
        if (!speech?.text || this.isRecordingFinished || this.pieceTranscripts.length !== pieceIndex) return;
        if (this.options.untilSilence) {
          if (this.options.allowHesitation && endsInHesitation(speech.text))
            this.segmenter.expectContinuation();
          return onPreview(window.start > 0 ? `… ${speech.text}` : speech.text);
        }
        const text = this.dictationPreview.revise(speech, window);
        if (text) onPreview(text);
      });
  }

  private enqueueTranscriptPiece(nextFrames: Buffer) {
    const piece = this.transcribeAudio(Buffer.concat(this.pendingFrames));
    this.dictationPreview = new DictationPreview();
    this.pendingFrames = [nextFrames];
    this.pendingBytes = nextFrames.length;
    this.pieceTranscripts.push(piece);
    piece.catch(() => {});
    const index = this.pieceTranscripts.length;
    if (this.options.onPiece)
      this.pieceDelivery = this.pieceDelivery
        .then(() => piece)
        .then(
          (text) => {
            if (this.isRecordingFinished) return;
            this.deliveredPieceCount = index;
            if (text) this.options.onPiece!(text);
          },
          () => {
            if (!this.isRecordingFinished) this.deliveredPieceCount = index;
          },
        );
  }

  private trackSpeechLevel(level: number, offset: number) {
    this.peakLevel = Math.max(this.peakLevel, level);
    const isSpeech = level > this.speechThreshold;
    if (isSpeech && this.acknowledgement === "playing") {
      this.acknowledgement = "finished";
      this.options.onSpeechResumed?.();
    }
    this.quietFrames = isSpeech ? 0 : this.quietFrames + 1;
    if (isSpeech && !this.hasSpeechInPiece) {
      this.hasSpeechInPiece = true;
      this.lastPreviewBytes = this.recordedBytes + offset;
    }
  }

  private scanAudioFrames(samples: Buffer, completeFrameBytes: number) {
    let hasReachedSilence = false;
    let pieceEndOffset: number | undefined;
    const canTranscribePieces =
      (!this.options.untilSilence || !!this.options.onPiece) &&
      !!this.workers.recognizer &&
      managedRecognition();
    for (
      let offset = 0;
      offset < completeFrameBytes;
      offset += PCM_FRAME_BYTES
    ) {
      const level = loudness(
        samples.subarray(offset, offset + PCM_FRAME_BYTES),
      );
      this.trackSpeechLevel(level, offset);
      if (
        canTranscribePieces &&
        pieceEndOffset === undefined &&
        this.hasSpeechInPiece &&
        this.quietFrames * PCM_FRAME_MS >= minimumPieceSilenceMs &&
        this.pendingBytes + offset + PCM_FRAME_BYTES >=
          (this.options.untilSilence ? minimumCallPieceBytes : minimumPieceBytes())
      ) {
        pieceEndOffset = offset + PCM_FRAME_BYTES;
        this.hasSpeechInPiece = false;
      }
      const hasDetectedSpeech = this.segmenter.heard;
      hasReachedSilence = this.segmenter.push(level) || hasReachedSilence;
      if (!hasDetectedSpeech && this.segmenter.heard) this.options.onSpeech?.();
    }
    return { hasReachedSilence, pieceEndOffset };
  }

  private trimLeadingSilence() {
    while (
      this.options.untilSilence &&
      !this.segmenter.heard &&
      this.pendingFrames.length > 1 &&
      this.pendingBytes - this.pendingFrames[0]!.length >= PCM_SAMPLE_RATE
    )
      this.pendingBytes -= this.pendingFrames.shift()!.length;
  }

  private reportMicrophoneLevel() {
    if (this.options.onLevel && Date.now() - this.lastLevelReport > 80) {
      this.options.onLevel(Math.min(1, Math.sqrt(this.peakLevel) * 2.5));
      this.lastLevelReport = Date.now();
      this.peakLevel = 0;
    }
  }

  private signalListeningPause() {
    if (!this.options.untilSilence || !this.options.onListeningPause) return;
    if (this.acknowledgement !== "available" || !this.segmenter.isListeningPause) return;
    this.acknowledgement = "playing";
    this.options.onListeningPause();
  }

  private acceptAudioChunk(chunk: Buffer) {
    if (this.isRecordingFinished) return;
    clearTimeout(this.stallTimer);
    this.stallTimer = setTimeout(
      () => this.failRecording(),
      microphoneTimeoutMs,
    );
    const samples = this.partialFrame.length
      ? Buffer.concat([this.partialFrame, chunk])
      : chunk;
    const completeFrameBytes =
      samples.length - (samples.length % PCM_FRAME_BYTES);
    const { hasReachedSilence, pieceEndOffset } = this.scanAudioFrames(
      samples,
      completeFrameBytes,
    );
    this.partialFrame = samples.subarray(completeFrameBytes);
    if (completeFrameBytes) {
      this.pendingFrames.push(
        samples.subarray(0, pieceEndOffset ?? completeFrameBytes),
      );
      this.pendingBytes += pieceEndOffset ?? completeFrameBytes;
      this.recordedBytes += completeFrameBytes;
      if (pieceEndOffset !== undefined)
        this.enqueueTranscriptPiece(
          samples.subarray(pieceEndOffset, completeFrameBytes),
        );
    }
    this.trimLeadingSilence();
    this.reportMicrophoneLevel();
    if (
      (this.options.untilSilence && hasReachedSilence) ||
      (this.options.untilSilence ? this.pendingBytes : this.recordedBytes) >
        maxRecordingBytes
    )
      this.finish(true);
    else {
      this.signalListeningPause();
      this.previewPendingSpeech();
    }
  }
}
