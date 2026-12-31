import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recognitionAudio, wav } from "./voice-pcm";
import { transcribe } from "./voice-recognition";
import type { AudioWorkers } from "./voice-process";

export async function withRecognitionWave<Transcript>(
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

interface TranscriptionTarget {
  language: string | undefined;
  workers: AudioWorkers;
  onPiece?: (text: string) => void;
  isFinished: () => boolean;
}

export class PieceTranscripts {
  private transcripts: Promise<string>[] = [];
  private deliveredCount = 0;
  private delivery = Promise.resolve();

  constructor(private readonly target: TranscriptionTarget) {}

  get count() {
    return this.transcripts.length;
  }

  get areAllDelivered() {
    return this.deliveredCount === this.transcripts.length;
  }

  private transcribeAudio(pcm: Buffer) {
    return withRecognitionWave(pcm, (file) =>
      transcribe(file, this.target.language, this.target.workers),
    );
  }

  addTail(pcm: Buffer) {
    this.transcripts.push(this.transcribeAudio(pcm));
  }

  addAndDeliver(pcm: Buffer) {
    const piece = this.transcribeAudio(pcm);
    this.transcripts.push(piece);
    piece.catch(() => {});
    if (this.target.onPiece) this.deliverInOrder(piece, this.transcripts.length);
  }

  private deliverInOrder(piece: Promise<string>, deliveredCount: number) {
    this.delivery = this.delivery
      .then(() => piece)
      .then(
        (text) => {
          if (this.target.isFinished()) return;
          this.deliveredCount = deliveredCount;
          if (text) this.target.onPiece!(text);
        },
        () => {
          if (!this.target.isFinished()) this.deliveredCount = deliveredCount;
        },
      );
  }

  async joinUndelivered() {
    const texts = await Promise.all(this.transcripts.slice(this.deliveredCount));
    return texts.filter(Boolean).join(" ");
  }
}
