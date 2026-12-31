import { t } from "../../i18n/core";
import { LivePreview } from "./dictation-live-preview";
import { PieceTranscripts } from "./dictation-transcription";
import { openRecorder } from "./voice-recorder";
import { voiceSetting } from "./voice-settings";
import type { VoiceSettings } from "../../domain/voice";
import {
  defaultWorkers,
  voiceNumberFromEnv,
  type AudioWorkers,
  type ChildProcess,
} from "./voice-process";
import { managedRecognition, warmRecognition } from "./voice-recognition";
import {
  PCM_FRAME_BYTES,
  PCM_FRAME_MS,
  PCM_SAMPLE_RATE,
  Segmenter,
  loudness,
} from "./voice-pcm";

export { endsInHesitation } from "./dictation-live-preview";
export { recorderCommands } from "./voice-recorder";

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
  private readonly pieces: PieceTranscripts;
  private readonly preview: LivePreview;
  private quietFrames = 0;
  private hasSpeechInPiece = false;
  private recordedBytes = 0;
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
    settings: DictationSettings | undefined,
    private readonly workers: AudioWorkers,
  ) {
    this.segmenter = new Segmenter(settings?.sensitivity, settings?.silenceMs);
    this.speechThreshold = settings?.sensitivity ?? voiceSetting("sensitivity");
    this.pieces = new PieceTranscripts({
      language: settings?.language,
      workers,
      onPiece: options.onPiece,
      isFinished: () => this.isRecordingFinished,
    });
    this.preview = new LivePreview({
      onPreview: options.onPreview,
      untilSilence: options.untilSilence,
      allowHesitation: options.allowHesitation,
      hold: options.hold,
      workers,
      segmenter: this.segmenter,
      isStale: (pieceCount) =>
        this.isRecordingFinished || this.pieces.count !== pieceCount,
    });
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
      (!hasAudibleTail && !this.pieces.count) ||
      (this.options.untilSilence && !this.segmenter.heard)
    )
      return this.dictationResult.resolve("");
    this.options.onRecorded?.();
    if (hasAudibleTail) this.pieces.addTail(pcm);
    this.dictationResult.resolve(this.pieces.joinUndelivered());
  }

  private previewPendingSpeech() {
    const canPreview =
      this.hasSpeechInPiece &&
      this.segmenter.heard &&
      this.pieces.areAllDelivered;
    if (!canPreview) return;
    this.preview.previewPending({
      frames: this.pendingFrames,
      bytes: this.pendingBytes,
      speechEnd: this.recordedBytes - this.quietFrames * PCM_FRAME_BYTES,
      pieceCount: this.pieces.count,
    });
  }

  private enqueueTranscriptPiece(nextFrames: Buffer) {
    const pcm = Buffer.concat(this.pendingFrames);
    this.preview.startNewPiece();
    this.pendingFrames = [nextFrames];
    this.pendingBytes = nextFrames.length;
    this.pieces.addAndDeliver(pcm);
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
      this.preview.markSpeechStart(this.recordedBytes + offset);
    }
  }

  private isPieceBoundary(offset: number) {
    if (
      !this.hasSpeechInPiece ||
      this.quietFrames * PCM_FRAME_MS < minimumPieceSilenceMs
    )
      return false;
    const minimumBytes = this.options.untilSilence
      ? minimumCallPieceBytes
      : minimumPieceBytes();
    return this.pendingBytes + offset + PCM_FRAME_BYTES >= minimumBytes;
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
        this.isPieceBoundary(offset)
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
    const bufferedBytes = this.options.untilSilence
      ? this.pendingBytes
      : this.recordedBytes;
    if (
      (this.options.untilSilence && hasReachedSilence) ||
      bufferedBytes > maxRecordingBytes
    )
      this.finish(true);
    else {
      this.signalListeningPause();
      this.previewPendingSpeech();
    }
  }
}
