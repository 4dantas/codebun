import type { Speech, SpeechOptions } from "../../../../src/adapters/voice/voice";
import type { Events } from "../../contracts/protocol";
import { CallSpeechPlayback } from "./call-speech";

interface AcknowledgmentOutput {
  speak(text: string, options: SpeechOptions): Speech;
  caption(caption: Events["callSpeech"]): void;
  speaking(): void;
  settledAfterPlaying(): void;
}

export class CallAcknowledgment {
  private timer?: ReturnType<typeof setTimeout>;
  private prepared?: { text: string; clip: Speech; release(): void };
  private playback?: CallSpeechPlayback;

  constructor(private readonly output: AcknowledgmentOutput) {}

  get text() {
    return this.prepared?.text;
  }

  get isPlaying() {
    return !!this.playback;
  }

  get done() {
    return this.prepared?.clip.done;
  }

  prepare(text: string, onSpoken: () => void) {
    const gate = Promise.withResolvers<void>();
    try {
      const clip = this.output.speak(text, {
        useCallIntonation: true,
        playAfter: gate.promise,
        onPiece: (piece) => {
          if (this.prepared?.clip !== clip) return;
          if (!this.playback) {
            onSpoken();
            this.output.speaking();
            this.playback = new CallSpeechPlayback(null, text, this.output.caption);
          }
          return this.playback.startPiece(piece);
        },
      });
      this.prepared = { text, clip, release: gate.resolve };
      const finish = () => this.finishClip(clip);
      void clip.done.then(finish, finish);
    } catch {
      this.clear();
    }
  }

  private finishClip(clip: Speech) {
    if (this.prepared?.clip !== clip) return;
    const wasPlaying = this.isPlaying;
    this.clear();
    if (wasPlaying) this.output.settledAfterPlaying();
  }

  schedule(text: string, delayMs: number, { onSpoken, isStillNeeded }: { onSpoken: () => void; isStillNeeded: () => boolean }) {
    if (this.text !== text) this.clear();
    this.timer = setTimeout(() => {
      if (!isStillNeeded()) return;
      if (!this.prepared) this.prepare(text, onSpoken);
      this.prepared?.release();
    }, delayMs);
  }

  clear() {
    clearTimeout(this.timer);
    this.prepared?.clip.stop();
    this.prepared?.release();
    this.prepared = undefined;
    this.playback?.stop();
    this.playback = undefined;
  }
}
