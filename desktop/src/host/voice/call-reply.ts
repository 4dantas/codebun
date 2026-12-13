import type { Coordinator } from "../../../../src/application/coordinator";
import {
  speakable,
  readyToSpeak,
  type Speech,
  type SpeechOptions,
} from "../../../../src/adapters/voice/voice";
import type { Events } from "../../contracts/protocol";
import { CallSpeechPlayback } from "./call-speech";

const replyBufferMs = 100;
const maximumPreparedClips = 2;

interface ReplyOutput {
  speak(text: string, options: SpeechOptions): Speech;
  caption(caption: Events["callSpeech"]): void;
  speaking(): void;
  waiting(): void;
  finished(error?: unknown): void;
}

export class CallReply {
  private playback?: CallSpeechPlayback;
  private rowId?: number | null;
  private script = "";
  private preparedLength = 0;
  private clips: Speech[] = [];
  private isFinal = false;
  private isStopped = false;
  private playbackError?: unknown;
  private stopObserving?: () => void;

  constructor(
    private readonly output: ReplyOutput,
    private readonly characterLimit: number,
    private readonly sentenceLimit?: number,
  ) {}

  observe(core: Coordinator) {
    const attendant = core.attendant;
    if (!attendant) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previousText = "";
    let previousRow: number | undefined;
    const observeText = () => {
      const segment = attendant.segment;
      if (segment?.role !== "assistant" || timer) return;
      if (segment.id === previousRow && segment.text === previousText) return;
      timer = setTimeout(() => {
        timer = undefined;
        const current = attendant.segment;
        if (core.attendant !== attendant || current?.role !== "assistant") return;
        previousRow = current.id;
        previousText = current.text;
        this.extend(readyToSpeak(current.text), current.id);
      }, replyBufferMs);
    };
    core.on("change", observeText);
    this.stopObserving = () => {
      core.off("change", observeText);
      clearTimeout(timer);
    };
  }

  finish(text: string, rowId: number | null) {
    if (this.isStopped) return;
    this.stopObserving?.();
    this.isFinal = true;
    if (this.playbackError) return this.complete(this.playbackError);
    if (!text) return this.complete();
    this.extend(text, rowId);
    if (!this.clips.length) this.complete();
  }

  stop() {
    this.isStopped = true;
    this.stopObserving?.();
    this.clearPlayback();
  }

  private clearPlayback() {
    for (const clip of this.clips.splice(0)) clip.stop();
    this.playback?.stop();
    this.playback = undefined;
    this.script = "";
    this.preparedLength = 0;
  }

  private extend(text: string, rowId: number | null) {
    const script = speakable(text, this.characterLimit, this.sentenceLimit);
    if (!script || this.isStopped) return;
    if (this.rowId !== rowId) this.clearPlayback();
    if (!script.startsWith(this.script) || script === this.script) return;
    this.rowId = rowId;
    this.script = script;
    this.playback ??= new CallSpeechPlayback(rowId, script, this.output.caption);
    this.playback.updateScript(script);
    this.prepareNextClip();
  }

  private prepareNextClip() {
    if (this.clips.length >= maximumPreparedClips || !this.playback) return;
    const text = this.script.slice(this.preparedLength).trim();
    if (!text) return;
    this.preparedLength = this.script.length;
    const playback = this.playback;
    if (!this.clips.length) this.output.speaking();
    try {
      const clip = this.output.speak(text, {
        useCallIntonation: true,
        playAfter: this.clips.at(-1)?.done,
        onPiece: (piece) => {
          if (this.playback === playback) return playback.startPiece(piece);
        },
      });
      this.clips.push(clip);
      void clip.done.then(
        () => this.finishClip(clip),
        (error) => {
          if (this.clips.includes(clip)) this.complete(error);
        },
      );
    } catch (error) {
      this.complete(error);
    }
  }

  private finishClip(clip: Speech) {
    if (!this.clips.includes(clip)) return;
    this.clips.splice(this.clips.indexOf(clip), 1);
    this.prepareNextClip();
    if (this.clips.length || this.isStopped) return;
    if (this.isFinal) this.complete();
    else this.output.waiting();
  }

  private complete(error?: unknown) {
    if (this.isStopped) return;
    if (!this.isFinal) {
      this.stopObserving?.();
      this.clearPlayback();
      this.playbackError = error;
      return this.output.waiting();
    }
    this.stop();
    this.output.finished(error);
  }
}
