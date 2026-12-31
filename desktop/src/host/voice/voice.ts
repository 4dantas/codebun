import type { Coordinator } from "../../../../src/application/coordinator";
import {
  errorMessage,
  type EngineId,
  type ModelOption,
} from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { Store } from "../../../../src/adapters/storage/store";
import { playTone } from "../../../../src/adapters/voice/tones";
import {
  createVoiceAudio,
  spokenLanguage,
  voiceSetting,
  voiceSettings,
  type Speech,
} from "../../../../src/adapters/voice/voice";
import type { VoiceSettings } from "../../../../src/domain/voice";
import type { TranscriptDelta, VoiceState } from "../../contracts/protocol";
import { runReportingErrors } from "../composition/run-reporting-errors";
import { readCallAgent, restoreAgentReplacedByCall, saveCallAgent } from "./call-agent";
import { CallLine } from "./call-line";
import { readCallTranscript } from "./call-transcript";
import { DictationControl } from "./dictation-control";
import { VoiceInstallation } from "./voice-installation";
import { localVoiceEngine, type VoiceEngine, type VoiceHost, type VoiceRuntime } from "./voice-ports";
import { clampToVoiceRange, saveVoiceSettings } from "./voice-settings";

export { modelsKey } from "../../../../src/application/models";
export { callAgent, forgetCallAgent } from "./call-agent";
export { callTimings } from "./call-state";
export type { VoiceEngine, VoiceHost } from "./voice-ports";

export class Voice {
  private engine: VoiceEngine;
  private readonly installation: VoiceInstallation;
  private readonly dictation: DictationControl;
  private readonly line: CallLine;

  constructor(private host: VoiceHost) {
    this.engine = {
      ...localVoiceEngine,
      ...createVoiceAudio(
        () => voiceSettings(this.readPreference),
        () => this.spokenLanguageCode(),
      ),
      tone: (name, loop) =>
        playTone(
          name,
          loop,
          voiceSetting("tones", this.readPreference)
            ? voiceSetting("toneLevel", this.readPreference)
            : 0,
        ),
      ...host.engine,
    };
    const runtime: VoiceRuntime = {
      host,
      engine: this.engine,
      readPreference: (key) => this.readPreference(key),
      spokenLanguageCode: () => this.spokenLanguageCode(),
      runReportingErrors: (work) => this.runReportingErrors(work),
    };
    this.installation = new VoiceInstallation(runtime);
    this.dictation = new DictationControl(runtime);
    this.line = new CallLine(runtime);
  }

  private readPreference = (key: string) =>
    this.host.core()?.store.preference(key);
  private spokenLanguageCode() {
    return spokenLanguage(this.readPreference, this.host.locale());
  }

  private runReportingErrors(work: () => unknown) {
    runReportingErrors(work, (error) => this.host.report("voice", error));
  }

  private canDictate(installed = this.engine.voiceInstalled()) {
    return installed || this.engine.otherRecognition();
  }

  private speechSetup() {
    const language = this.spokenLanguageCode();
    const kokoro = this.engine.kokoroState(language);
    return {
      kokoro,
      installed: kokoro?.installed ?? this.engine.voiceInstalled(language),
      downloadBytes: kokoro?.downloadBytes ?? this.engine.voiceDownloadSize(),
    };
  }

  private callState(): VoiceState["call"] {
    const call = this.line.call;
    return call && {
      state: call.state,
      muted: call.muted,
      answeredAt: call.answeredAt,
      agent: call.agent,
      task: call.task,
    };
  }

  state(): VoiceState {
    const setup = this.speechSetup();
    return {
      supported: this.engine.voiceSupported(),
      ...setup,
      canDictate: setup.installed || this.canDictate(),
      installing: this.installation.progress,
      dictation: this.dictation.state,
      call: this.callState(),
      callAgent: this.agent(),
    };
  }

  cancelInstall() {
    this.installation.cancel();
  }

  install() {
    if (this.installation.progress !== undefined) return;
    this.installation.start(this.speechSetup().kokoro ? "kokoro" : "supertonic");
  }

  async dictationStart() {
    if (this.line.call) throw new Error(t("voice.onCall"));
    if (this.dictation.isActive) throw new Error(t("voice.dictating"));
    if (!this.canDictate()) throw new Error(t("voice.notInstalled"));
    await this.dictation.start();
  }

  dictationStop() {
    return this.dictation.stop();
  }

  dictationCancel() {
    this.dictation.cancel();
  }

  agent(): VoiceState["callAgent"] {
    return readCallAgent(() => this.host.core().store);
  }

  setAgent(agent: VoiceState["callAgent"]) {
    saveCallAgent(this.host.core().store, agent);
    this.host.changed();
  }

  settings(changes: Partial<VoiceSettings> = {}): VoiceSettings {
    saveVoiceSettings(this.host.core().store, changes);
    if (changes.language) this.host.changed();
    return voiceSettings(this.readPreference);
  }

  private sampleSpeech?: Speech;
  sample(overrides: { speaker?: unknown }) {
    if (!this.speechSetup().installed) throw new Error(t("voice.notInstalled"));
    this.sampleSpeech?.stop();
    const speech = (this.sampleSpeech = this.engine.speak(
      t("voice.sample"),
      this.spokenLanguageCode(),
      {
        speaker: clampToVoiceRange("speaker", overrides.speaker),
      },
    ));
    void speech.done.catch((error) =>
      this.runReportingErrors(() =>
        this.host.toast("error", errorMessage(error)),
      ),
    );
  }

  models(core: Coordinator, engine: EngineId): ModelOption[] {
    return core.cachedModels(engine);
  }

  callStart(taskId?: string) {
    const current = this.line.call;
    if (current) {
      if (current.task?.id !== taskId) throw new Error(t("voice.onCall"));
      return;
    }
    this.requireCallReady();
    this.line.dial({
      taskId,
      savedAgent: this.agent(),
      models: (core, engine) => this.models(core, engine),
    });
  }

  private requireCallReady() {
    if (this.host.core().attendant?.sideQuestion)
      throw new Error(t("btw.inProgress"));
    if (!this.speechSetup().installed) throw new Error(t("voice.notInstalled"));
    if (this.host.welcome()) throw new Error(t("host.noFolder"));
    if (this.dictation.isActive) throw new Error(t("voice.dictating"));
  }

  callEnd(isAppRunning = true) {
    return this.line.end(isAppRunning);
  }

  callInterrupt() {
    this.line.interrupt();
  }

  callMute(muted: boolean) {
    this.line.mute(muted);
  }

  rows(): TranscriptDelta | undefined {
    const call = this.line.call;
    return call && readCallTranscript(call);
  }

  reset() {
    this.dictationCancel();
    this.runReportingErrors(() => this.callEnd());
  }

  shutdown() {
    this.cancelInstall();
    this.dictationCancel();
    this.sampleSpeech?.stop();
    this.sampleSpeech = undefined;
    if (this.line.call) this.runReportingErrors(() => this.callEnd(false));
    else {
      this.engine.stopRecognition();
      this.engine.stopSpeechEngine();
    }
  }

  reopening(store: Store, conversationId: string) {
    restoreAgentReplacedByCall(store, conversationId);
  }
}
