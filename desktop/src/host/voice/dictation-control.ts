import type { Dictation, DictationOptions } from "../../../../src/adapters/voice/voice";
import { errorMessage } from "../../../../src/domain/types";
import type { VoiceState } from "../../contracts/protocol";
import type { VoiceRuntime } from "./voice-ports";

interface DictationSession {
  microphone: Promise<Dictation>;
  state: NonNullable<VoiceState["dictation"]>;
  stopping?: boolean;
  pieces: string[];
}

export class DictationControl {
  private session?: DictationSession;

  constructor(private readonly runtime: VoiceRuntime) {}

  get state() {
    return this.session?.state;
  }

  get isActive() {
    return !!this.session;
  }

  async start() {
    const session: DictationSession = {
      state: "starting",
      pieces: [],
      microphone: Promise.resolve().then(() =>
        this.runtime.engine.startDictation(this.recordingOptions(() => session)),
      ),
    };
    this.session = session;
    this.runtime.host.level(0);
    this.runtime.host.changed();
    await this.watchRecording(session);
    if (this.session !== session) return;
    session.state = "recording";
    this.runtime.host.changed();
  }

  private recordingOptions(recorded: () => DictationSession): DictationOptions {
    const { host } = this.runtime;
    const isCurrent = () => this.session === recorded();
    return {
      onLevel: (level) => {
        if (isCurrent()) host.level(level);
      },
      onPreview: (text) => {
        if (isCurrent() && !recorded().stopping) host.dictationPreview(text);
      },
      onPiece: (text) => {
        if (!isCurrent()) return;
        recorded().pieces.push(text);
        host.piece(text);
      },
      onRecorded: () => {
        if (!isCurrent()) return;
        recorded().state = "transcribing";
        host.changed();
      },
    };
  }

  private async watchRecording(session: DictationSession) {
    const { host } = this.runtime;
    try {
      const recording = await session.microphone;
      void recording.text.catch((error) =>
        this.runtime.runReportingErrors(() => this.failRecording(session, error)),
      );
    } catch (error) {
      if (this.session === session) {
        this.session = undefined;
        host.changed();
      }
      throw error;
    }
  }

  private failRecording(session: DictationSession, error: unknown) {
    if (this.session !== session || session.stopping) return;
    this.release();
    this.runtime.host.toast("error", errorMessage(error));
  }

  private release() {
    this.session = undefined;
    this.runtime.host.level(0);
    this.runtime.host.changed();
  }

  async stop() {
    const session = this.session;
    if (!session || session.stopping) return "";
    session.stopping = true;
    try {
      const text = await (await session.microphone).stop();
      if (this.session !== session) return null;
      return [...session.pieces, text].map((piece) => piece.trim()).filter(Boolean).join(" ");
    } catch (error) {
      if (this.session !== session) return null;
      throw error;
    } finally {
      if (this.session === session) this.release();
    }
  }

  cancel() {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    this.runtime.host.level(0);
    session.microphone.then(
      (dictation) => this.runtime.runReportingErrors(() => dictation.cancel()),
      () => {},
    );
    this.runtime.host.changed();
  }
}
