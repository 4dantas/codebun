import { DictationPreview, type SpeechPreview } from "./dictation-preview";
import { withRecognitionWave } from "./dictation-transcription";
import {
  managedRecognition,
  previewSpeech,
  warmRecognition,
} from "./voice-recognition";
import type { AudioWorkers } from "./voice-process";
import { PCM_FRAME_BYTES, PCM_FRAME_MS, PCM_SAMPLE_RATE, type Segmenter } from "./voice-pcm";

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

interface LivePreviewSession {
  onPreview?: (text: string) => void;
  untilSilence?: boolean;
  allowHesitation?: boolean;
  hold?: boolean;
  workers: AudioWorkers;
  segmenter: Segmenter;
  isStale: (pieceCount: number) => boolean;
}

interface PendingSpeech {
  frames: Buffer[];
  bytes: number;
  speechEnd: number;
  pieceCount: number;
}

export class LivePreview {
  private lastPreviewBytes = 0;
  private isPreviewPending = false;
  private dictationPreview = new DictationPreview();

  constructor(private readonly session: LivePreviewSession) {}

  markSpeechStart(recordedBytes: number) {
    this.lastPreviewBytes = recordedBytes;
  }

  startNewPiece() {
    this.dictationPreview = new DictationPreview();
  }

  private isDue(speechEnd: number) {
    return (
      !!this.session.onPreview &&
      !this.isPreviewPending &&
      speechEnd - this.lastPreviewBytes >= previewIntervalBytes &&
      managedRecognition()
    );
  }

  private hasRecognizer() {
    const { workers, hold } = this.session;
    if (!workers.recognizer) warmRecognition(undefined, hold, workers);
    return !!workers.recognizer;
  }

  previewPending({ frames, bytes, speechEnd, pieceCount }: PendingSpeech) {
    if (!this.isDue(speechEnd)) return;
    this.lastPreviewBytes = speechEnd;
    if (!this.hasRecognizer()) return;
    const audio = recentAudio(frames);
    const window = {
      start: (bytes - audio.length) / pcmBytesPerSecond,
      end: bytes / pcmBytesPerSecond,
    };
    this.isPreviewPending = true;
    void withRecognitionWave(audio, (file) =>
      previewSpeech(file, this.session.workers),
    )
      .catch(() => undefined)
      .then((speech) => {
        this.isPreviewPending = false;
        if (speech?.text && !this.session.isStale(pieceCount))
          this.publish(speech, window);
      });
  }

  private publish(
    speech: SpeechPreview,
    window: { start: number; end: number },
  ) {
    const { untilSilence, allowHesitation, segmenter } = this.session;
    const onPreview = this.session.onPreview!;
    if (untilSilence) {
      if (allowHesitation && endsInHesitation(speech.text))
        segmenter.expectContinuation();
      return onPreview(window.start > 0 ? `… ${speech.text}` : speech.text);
    }
    const text = this.dictationPreview.revise(speech, window);
    if (text) onPreview(text);
  }
}
