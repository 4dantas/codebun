import { errorMessage } from "../../../../src/domain/types";
import type { VoiceRuntime } from "./voice-ports";

const installProgressIntervalMs = 100;

export class VoiceInstallation {
  progress?: number;
  private controller?: AbortController;

  constructor(private readonly runtime: VoiceRuntime) {}

  cancel() {
    this.controller?.abort();
  }

  start(engine: "kokoro" | "supertonic") {
    const { host } = this.runtime;
    const installation = this.controller = new AbortController();
    this.progress = 0;
    host.changed();
    this.runtime.runReportingErrors(async () => {
      try {
        await this.download(engine, installation.signal);
      } catch (error) {
        if (!installation.signal.aborted) host.toast("error", errorMessage(error));
      } finally {
        this.controller = undefined;
        this.progress = undefined;
        host.changed();
      }
    });
  }

  private download(engine: "kokoro" | "supertonic", signal: AbortSignal) {
    let lastProgressAt = 0;
    return this.runtime.engine.installVoice((fraction) => {
      if (Date.now() - lastProgressAt < installProgressIntervalMs) return;
      lastProgressAt = Date.now();
      this.progress = fraction;
      this.runtime.host.changed();
    }, engine, signal);
  }
}
