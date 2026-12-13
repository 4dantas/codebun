import type { SpeechPiece } from "../../../../src/adapters/voice/voice";
import type { Events } from "../../contracts/protocol";

const captionIntervalMs = 40;
const voicedLevel = 0.05;
const captionWords = new Intl.Segmenter(undefined, { granularity: "word" });

interface PlayingPiece extends SpeechPiece {
  wordStarts: number[];
  startedAt: number;
}

function voicedSpan({ levels, frameMs, durationMs }: SpeechPiece) {
  const firstVoiced = levels.findIndex((level) => level > voicedLevel);
  if (firstVoiced < 0) return { startMs: 0, endMs: durationMs };
  const lastVoiced = levels.findLastIndex((level) => level > voicedLevel);
  return {
    startMs: firstVoiced * frameMs,
    endMs: Math.min(durationMs, (lastVoiced + 1) * frameMs),
  };
}

export function revealedTextEnd(
  piece: SpeechPiece & { wordStarts: number[] },
  elapsedMs: number,
) {
  const { startMs, endMs } = voicedSpan(piece);
  if (elapsedMs < startMs) return 0;
  const progress = Math.min(1, (elapsedMs - startMs) / Math.max(1, endMs - startMs));
  const cursor = progress * piece.text.length;
  const revealedWords = piece.wordStarts.filter((start) => start <= cursor).length;
  if (!revealedWords) return 0;
  return piece.wordStarts[revealedWords] ?? piece.text.length;
}

export function wordStartsOf(text: string) {
  return [...captionWords.segment(text)]
    .filter((segment) => segment.isWordLike)
    .map((segment) => segment.index);
}

export class CallSpeechPlayback {
  private completedText = "";
  private playingPiece?: PlayingPiece;
  private captionTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly rowId: number | null,
    private script: string,
    private readonly emit: (caption: Events["callSpeech"]) => void,
  ) {}

  updateScript(script: string) {
    if (script === this.script) return;
    this.script = script;
    this.publishProgress();
  }

  startPiece(piece: SpeechPiece) {
    const playingPiece = {
      ...piece,
      wordStarts: wordStartsOf(piece.text),
      startedAt: performance.now(),
    };
    this.playingPiece = playingPiece;
    this.captionTimer ??= setInterval(
      () => this.publishProgress(),
      captionIntervalMs,
    );
    this.publishProgress();
    return () => {
      if (this.playingPiece !== playingPiece) return;
      this.completedText = this.joinCaption(piece.text);
      this.playingPiece = undefined;
      clearInterval(this.captionTimer);
      this.captionTimer = undefined;
      this.publishProgress();
    };
  }

  stop() {
    clearInterval(this.captionTimer);
    this.captionTimer = undefined;
    this.playingPiece = undefined;
    this.emit({ text: "", level: 0, rowId: null, script: "" });
  }

  private joinCaption(text: string) {
    return [this.completedText, text].filter(Boolean).join(" ");
  }

  private publishProgress() {
    const { rowId, script } = this;
    const piece = this.playingPiece;
    if (!piece || !piece.durationMs) {
      this.emit({ text: this.completedText, level: 0, rowId, script });
      return;
    }
    const elapsedMs = performance.now() - piece.startedAt;
    const textEnd = revealedTextEnd(piece, elapsedMs);
    const text = this.joinCaption(piece.text.slice(0, textEnd).trimEnd());
    const level =
      elapsedMs < piece.durationMs
        ? (piece.levels[Math.floor(elapsedMs / piece.frameMs)] ?? 0)
        : 0;
    this.emit({ text, level, rowId, script });
  }
}
