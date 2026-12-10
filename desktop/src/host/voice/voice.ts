import type { Coordinator } from "../../../../src/application/coordinator";
import { agentName } from "../../../../src/domain/agent-identity";
import { modelsKey, newestModel } from "../../../../src/application/models";
export { modelsKey } from "../../../../src/application/models";
import {
  errorMessage,
  isEngine,
  type EngineId,
  type Message,
  type ModelOption,
} from "../../../../src/domain/types";
import { randomPhrasing, t } from "../../../../src/i18n/core";
import type { Store } from "../../../../src/adapters/storage/store";
import { playTone, type Tone } from "../../../../src/adapters/voice/tones";
import {
  installVoice,
  createVoiceAudio,
  speakable,
  spokenLanguage,
  voiceDefaults,
  voiceDownloadSize,
  voiceInstalled,
  voiceRanges,
  voiceSetting,
  voiceSettings,
  voiceSupported,
  type Dictation,
  type Speech,
} from "../../../../src/adapters/voice/voice";
import type { VoiceSettings } from "../../../../src/domain/voice";
import { runReportingErrors } from "../composition/run-reporting-errors";
import { CallSpeechPlayback } from "./call-speech";
import { isFarewell } from "../../../../src/adapters/voice/voice-farewell";
import type { Locale } from "../../../../src/i18n";
import type { Events, TranscriptDelta, VoiceState } from "../../contracts/protocol";

const localVoiceEngine = {
  voiceSupported,
  voiceInstalled,
  voiceDownloadSize,
  installVoice,
  otherRecognition: () =>
    !!(
      process.env.CODEBUN_STT_COMMAND ||
      process.env.CODEBUN_STT === "openai" ||
      Bun.which("whisper-cli") ||
      Bun.which("whisper-cpp")
    ),
};
export type VoiceEngine = typeof localVoiceEngine &
  ReturnType<typeof createVoiceAudio> & { tone: typeof playTone };

export interface VoiceHost {
  draw(text: string): void;
  interceptCallSpeech(utterance: string): boolean;
  engine?: Partial<VoiceEngine>;
  changed(): void;
  report(operation: string, error: unknown): void;
  locale(): Locale;
  level(microphoneLevel: number): void;
  speech(caption: Events["callSpeech"]): void;
  hearing(text: string): void;
  piece(text: string): void;
  toast(kind: "info" | "error", text: string): void;
  core(): Coordinator;
  welcome(): boolean;
}

type Agent = NonNullable<VoiceState["callAgent"]>;

interface Call {
  core: Coordinator;
  state: NonNullable<VoiceState["call"]>["state"];
  muted: boolean;
  answeredAt?: number;
  agent: Agent;
  task?: { id: string; name: string };
  actorId?: string;
  sentRowTexts: Map<number, string>;
  needsRowReset: boolean;
  microphone?: Promise<Dictation>;
  hasHeardSpeech?: boolean;
  heardPieces: string[];
  speech?: { audio: Speech; playback: CallSpeechPlayback };
  activeTone?: Tone;
  thinkingTimer?: ReturnType<typeof setTimeout>;
  onCallNotice: () => void;
}

const installProgressIntervalMs = 100;
const hangupToneLimitMs = 2000;
const thinkingToneLimitMs = 1000;
const callTranscriptRows = 200;
const spokenCharacterLimits = { normal: 900, short: 200 };

export const callTimings = {
  ringWait: 300,
  answerWait: 400,
  thinkAfter: 1200,
  thinkEvery: 2500,
};

const callAgentKey = "desktop:callAgent";
const agentReplacedByCallKey = (conversationId: string) =>
  `desktop:callReplaced:${conversationId}`;

const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const effortRank = (effort: string) => (efforts.indexOf(effort) + 99) % 99;
const lightestEffort = (model?: ModelOption) =>
  model?.efforts.toSorted(
    (first, second) => effortRank(first) - effortRank(second),
  )[0];

export function callAgent(
  savedAgent: Agent | undefined,
  engine: EngineId,
  models: ModelOption[],
): Agent {
  const fastModel = savedAgent?.model
    ? undefined
    : models.find((model) =>
        /haiku|mini|flash|fast/i.test(`${model.id} ${model.name}`),
      );
  const modelId =
    savedAgent?.model ||
    newestModel(models, fastModel?.id)?.id ||
    fastModel?.id;
  const model = models.find((candidate) =>
    modelId ? candidate.id === modelId : candidate.isDefault,
  );
  const savedEffort = savedAgent?.effort;
  const effort =
    savedEffort &&
    (!model?.efforts.length || model.efforts.includes(savedEffort))
      ? savedEffort
      : lightestEffort(model);
  return { engine: savedAgent?.engine ?? engine, model: modelId, effort };
}

const clampToVoiceRange = (
  name: keyof typeof voiceRanges,
  settingValue: unknown,
) =>
  typeof settingValue === "number" && Number.isFinite(settingValue)
    ? Math.min(
        voiceRanges[name][1],
        Math.max(voiceRanges[name][0], settingValue),
      )
    : undefined;

const waitForToneOrCut = async (tone: Tone, timeoutMs: number) => {
  const hasFinished = await Promise.race([
    tone.done.then(() => true),
    Bun.sleep(timeoutMs).then(() => false),
  ]);
  if (!hasFinished) tone.stop(true);
};

export class Voice {
  private engine: VoiceEngine;
  private installing?: number;
  private dictation?: {
    microphone: Promise<Dictation>;
    state: NonNullable<VoiceState["dictation"]>;
    stopping?: boolean;
    whiteboard: boolean;
  };
  private call?: Call;
  private callGeneration = 0;
  private previousCallClosing: Promise<unknown> = Promise.resolve();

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
  }

  private readPreference = (key: string) =>
    this.host.core()?.store.preference(key);
  private spokenLanguageCode() {
    return spokenLanguage(this.readPreference, this.host.locale());
  }

  private runReportingErrors(work: () => unknown) {
    runReportingErrors(work, (error) => this.host.report("voice", error));
  }

  state(): VoiceState {
    return {
      supported: this.engine.voiceSupported(),
      installed: this.engine.voiceInstalled(),
      downloadBytes: this.engine.voiceDownloadSize(),
      installing: this.installing,
      dictation: this.dictation?.whiteboard ? undefined : this.dictation?.state,
      whiteboardRecording: this.dictation?.whiteboard ? this.dictation.state : undefined,
      call: this.call && {
        state: this.call.state,
        muted: this.call.muted,
        answeredAt: this.call.answeredAt,
        agent: this.call.agent,
        task: this.call.task,
      },
      callAgent: this.agent(),
    };
  }

  install() {
    if (this.installing !== undefined) return;
    this.installing = 0;
    this.host.changed();
    let lastProgressAt = 0;
    this.runReportingErrors(async () => {
      try {
        await this.engine.installVoice((fraction) => {
          if (Date.now() - lastProgressAt < installProgressIntervalMs) return;
          lastProgressAt = Date.now();
          this.installing = fraction;
          this.host.changed();
        });
      } catch (error) {
        this.host.toast("error", errorMessage(error));
      } finally {
        this.installing = undefined;
        this.host.changed();
      }
    });
  }

  async dictationStart(whiteboard = false) {
    if (this.call) throw new Error(t("voice.onCall"));
    if (this.dictation) throw new Error(t("voice.dictating"));
    if (!this.engine.voiceInstalled() && !this.engine.otherRecognition())
      throw new Error(t("voice.notInstalled"));
    const isCurrent = () => this.dictation === session;
    const session: NonNullable<Voice["dictation"]> = {
      whiteboard,
      state: "starting",
      microphone: Promise.resolve().then(() =>
        this.engine.startDictation({
          transcribeAtPauses: whiteboard,
          onLevel: (level) => {
            if (isCurrent()) this.host.level(level);
          },
          onPiece: (text) => {
            if (!isCurrent()) return;
            if (whiteboard) this.host.draw(text);
            else this.host.piece(text);
          },
          onRecorded: () => {
            if (!isCurrent()) return;
            session.state = "transcribing";
            this.host.changed();
          },
        }),
      ),
    };
    this.dictation = session;
    this.host.level(0);
    this.host.changed();
    try {
      const recording = await session.microphone;
      void recording.text.then(
        (text) => {
          if (!whiteboard || !isCurrent() || session.stopping) return;
          this.dictation = undefined;
          if (text.trim()) this.host.draw(text);
          this.host.changed();
        },
        (error) => this.runReportingErrors(() => {
          if (!isCurrent() || session.stopping) return;
          this.dictation = undefined;
          this.host.level(0);
          this.host.changed();
          this.host.toast("error", errorMessage(error));
        }),
      );
    } catch (error) {
      if (isCurrent()) {
        this.dictation = undefined;
        this.host.changed();
      }
      throw error;
    }
    if (!isCurrent()) return;
    session.state = "recording";
    this.host.changed();
  }

  async dictationStop(whiteboard = false) {
    const session = this.dictation;
    if (!session || session.whiteboard !== whiteboard || session.stopping) return "";
    session.stopping = true;
    try {
      const text = await (await session.microphone).stop();
      if (this.dictation !== session) return null;
      if (!whiteboard) return text;
      if (text.trim()) this.host.draw(text);
      return null;
    } catch (error) {
      if (this.dictation !== session) return null;
      throw error;
    } finally {
      if (this.dictation === session) {
        this.dictation = undefined;
        this.host.level(0);
        this.host.changed();
      }
    }
  }

  dictationCancel(whiteboard = false) {
    const session = this.dictation;
    if (!session || session.whiteboard !== whiteboard) return;
    this.dictation = undefined;
    this.host.level(0);
    session.microphone.then(
      (dictation) => this.runReportingErrors(() => dictation.cancel()),
      () => {},
    );
    this.host.changed();
  }

  agent(): VoiceState["callAgent"] {
    try {
      const savedAgent = JSON.parse(
        this.host.core().store.preference(callAgentKey) || "null",
      );
      if (savedAgent && isEngine(savedAgent.engine))
        return {
          engine: savedAgent.engine,
          model: savedAgent.model || undefined,
          effort:
            typeof savedAgent.effort === "string" && savedAgent.effort
              ? savedAgent.effort
              : undefined,
        };
    } catch {}
    return undefined;
  }

  setAgent(agent: VoiceState["callAgent"]) {
    this.host
      .core()
      .store.setPreference(callAgentKey, JSON.stringify(agent ?? null));
    this.host.changed();
  }

  settings(changes: Partial<VoiceSettings> = {}): VoiceSettings {
    const store = this.host.core().store;
    for (const [setting, settingValue] of Object.entries(changes)) {
      const fallback = voiceDefaults[setting as keyof VoiceSettings];
      const isValidSetting =
        fallback !== undefined &&
        typeof settingValue === typeof fallback &&
        (setting !== "detail" ||
          settingValue === "short" ||
          settingValue === "normal") &&
        (setting !== "language" ||
          /^(auto|[a-z]{2,3})$/.test(String(settingValue)));
      if (!isValidSetting)
        throw new Error(t("voice.badSetting", { name: setting }));
      store.setPreference(`voice:${setting}`, String(settingValue));
    }
    return voiceSettings(this.readPreference);
  }

  private sampleSpeech?: Speech;
  sample(overrides: { speaker?: unknown; speed?: unknown }) {
    if (!this.engine.voiceInstalled()) throw new Error(t("voice.notInstalled"));
    this.sampleSpeech?.stop();
    const speech = (this.sampleSpeech = this.engine.speak(
      t("voice.sample"),
      this.spokenLanguageCode(),
      {
        speaker: clampToVoiceRange("speaker", overrides.speaker),
        speed: clampToVoiceRange("speed", overrides.speed),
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
    if (this.call) {
      if (this.call.task?.id !== taskId) throw new Error(t("voice.onCall"));
      return;
    }
    if (this.host.core().attendant?.sideQuestion)
      throw new Error(t("btw.inProgress"));
    if (!this.engine.voiceInstalled()) throw new Error(t("voice.notInstalled"));
    if (this.host.welcome()) throw new Error(t("host.noFolder"));
    if (this.dictation) throw new Error(t("voice.dictating"));
    const core = this.host.core();
    const discussedTask =
      taskId === undefined
        ? undefined
        : core.tasks.find((task) => task.id === taskId);
    if (taskId !== undefined && !discussedTask)
      throw new Error(t("core.taskNotFound"));
    const savedAgent = this.agent();
    const engine = savedAgent?.engine ?? core.main.engine;
    const { effort, ...chosenAgent } = callAgent(
      savedAgent,
      engine,
      this.models(core, engine),
    );
    const call: Call = {
      core,
      state: "connecting",
      muted: false,
      agent: chosenAgent,
      task: discussedTask && {
        id: discussedTask.id,
        name: agentName(discussedTask),
      },
      sentRowTexts: new Map(),
      needsRowReset: true,
      heardPieces: [],
      onCallNotice: () =>
        queueMicrotask(() =>
          this.runReportingErrors(() => this.deliverCallNotice(call)),
        ),
    };
    this.call = call;
    this.host.changed();
    this.runReportingErrors(async () => {
      try {
        await this.connect(call, effort);
      } catch (error) {
        if (this.call === call) await this.callEnd();
        throw error;
      }
    });
  }

  private deliverCallNotice(call: Call) {
    if (call !== this.call || call.state !== "listening") return;
    if (!call.core.callPending() || call.hasHeardSpeech) return;
    this.silenceCall(call);
    this.takeTurn(call, "");
  }

  private async connect(call: Call, effort?: string) {
    const isCurrentCall = () => call === this.call;
    const ring = (call.activeTone = this.engine.tone("ring", true));
    call.microphone = this.engine.startDictation({ hold: true });
    call.microphone.catch(() => {});
    this.engine.warmSpeech(true);
    const { core } = call;
    try {
      if (!(await this.openAttendant(call, effort))) return;
    } catch (error) {
      if (!isCurrentCall()) return;
      this.host.toast("error", errorMessage(error));
      return void this.callEnd();
    }
    ring.stop();
    await waitForToneOrCut(ring, callTimings.ringWait);
    if (!isCurrentCall()) return;
    await waitForToneOrCut(
      (call.activeTone = this.engine.tone("answer")),
      callTimings.answerWait,
    );
    if (!isCurrentCall()) return;
    call.activeTone = undefined;
    call.answeredAt = Date.now();
    core.on("callNotice", call.onCallNotice);
    this.speak(call, randomPhrasing("call.greeting"));
  }

  private async openAttendant(call: Call, effort?: string) {
    const { core } = call;
    await this.previousCallClosing;
    if (call !== this.call) return false;
    const actor = await core.openCall(
      { ...call.agent, effort },
      false,
      call.task?.id,
    );
    if (call !== this.call) return false;
    call.actorId = actor.id;
    const { modelOptions, selectedModel } = actor.session!.capabilities;
    if (modelOptions)
      core.store.setPreference(
        modelsKey(actor.engine),
        JSON.stringify(modelOptions),
      );
    call.agent = {
      engine: actor.engine,
      model: selectedModel || call.agent.model,
    };
    return true;
  }

  callEnd(isAppRunning = true) {
    const call = this.call;
    if (!call) return this.previousCallClosing;
    this.call = undefined;
    this.silenceCall(call);
    this.engine.stopRecognition();
    this.engine.stopSpeechEngine();
    call.activeTone?.stop(true);
    call.core.off("callNotice", call.onCallNotice);
    this.host.changed();
    if (!isAppRunning) return this.previousCallClosing;
    this.runReportingErrors(() =>
      waitForToneOrCut(this.engine.tone("hangup"), hangupToneLimitMs),
    );
    const previousClosing = this.previousCallClosing;
    return (this.previousCallClosing = (async () => {
      await previousClosing;
      await call.core.closeCall();
    })().catch((error) => this.host.report("end call", error)));
  }

  callInterrupt() {
    const call = this.call;
    if (!call || call.state === "connecting") return;
    const wasThinking = call.state === "thinking";
    this.silenceCall(call);
    if (!wasThinking) return this.resumeListening(call);
    const generation = this.callGeneration;
    this.runReportingErrors(async () => {
      try {
        await call.core.interruptCall();
      } catch (error) {
        this.host.toast("error", errorMessage(error));
      } finally {
        if (generation === this.callGeneration && call === this.call)
          this.resumeListening(call);
      }
    });
  }

  callMute(muted: boolean) {
    const call = this.call;
    if (!call || call.muted === muted) return;
    call.muted = muted;
    if (muted && call.state === "transcribing") {
      this.silenceCall(call);
      call.state = "listening";
    } else if (muted && call.state === "listening") this.silenceCall(call);
    this.host.changed();
    if (call.state === "listening") this.resumeListening(call);
  }

  rows(): TranscriptDelta | undefined {
    const call = this.call;
    if (!call) return undefined;
    const rows: Message[] = call.actorId
      ? call.core.store
          .messages(
            call.core.conversation.id,
            callTranscriptRows,
            undefined,
            call.actorId,
          )
          .filter((row) => ["user", "assistant", "tool"].includes(row.role))
      : [];
    const changedRows = rows.filter(
      (row) => call.sentRowTexts.get(row.id) !== row.text,
    );
    for (const row of changedRows) call.sentRowTexts.set(row.id, row.text);
    const reset = call.needsRowReset;
    call.needsRowReset = false;
    return reset || changedRows.length
      ? { conversationId: call.core.conversation.id, reset, rows: changedRows }
      : undefined;
  }

  reset() {
    this.dictationCancel(this.dictation?.whiteboard);
    this.runReportingErrors(() => this.callEnd());
  }

  shutdown() {
    this.dictationCancel(this.dictation?.whiteboard);
    this.sampleSpeech?.stop();
    this.sampleSpeech = undefined;
    if (this.call) this.runReportingErrors(() => this.callEnd(false));
    else {
      this.engine.stopRecognition();
      this.engine.stopSpeechEngine();
    }
  }

  reopening(store: Store, conversationId: string) {
    const key = agentReplacedByCallKey(conversationId);
    const savedAgentSettings = store.preference(key);
    if (!savedAgentSettings) return;
    store.setPreference(key, "");
    const conversation = store.conversation(conversationId);
    const { engine, model, effort, ultracode } = JSON.parse(savedAgentSettings);
    if (conversation && isEngine(engine))
      store.saveConversation({
        ...conversation,
        engine,
        model,
        effort,
        ultracode,
      });
  }

  private silenceCall(call: Call) {
    this.callGeneration++;
    this.host.level(0);
    call.microphone?.then(
      (dictation) => this.runReportingErrors(() => dictation.cancel()),
      () => {},
    );
    call.microphone = undefined;
    call.hasHeardSpeech = false;
    this.hearPieces(call, []);
    const speech = call.speech;
    call.speech = undefined;
    speech?.audio.stop();
    speech?.playback.stop();
    this.stopThinking(call);
  }

  private startThinking(call: Call) {
    if (call.thinkingTimer) return;
    const generation = this.callGeneration;
    const scheduleThinkingTone = (wait: number) => {
      call.thinkingTimer = setTimeout(
        () =>
          this.runReportingErrors(() => {
            if (generation !== this.callGeneration || call !== this.call)
              return;
            scheduleThinkingTone(callTimings.thinkEvery);
            return waitForToneOrCut(
              this.engine.tone("thinking"),
              thinkingToneLimitMs,
            );
          }),
        wait,
      );
    };
    scheduleThinkingTone(callTimings.thinkAfter);
  }

  private stopThinking(call: Call) {
    clearTimeout(call.thinkingTimer);
    call.thinkingTimer = undefined;
  }

  private resumeListening(call: Call) {
    this.stopThinking(call);
    call.state = "listening";
    this.host.changed();
    if (call.core.callPending()) return this.takeTurn(call, "");
    if (!call.muted && !call.microphone)
      this.runReportingErrors(() =>
        this.listen(call).catch((error) =>
          this.host.toast("error", errorMessage(error)),
        ),
      );
  }

  private muteAfterMicrophoneFailure(call: Call, error: unknown) {
    this.host.toast("error", errorMessage(error));
    this.silenceCall(call);
    call.muted = true;
    this.resumeListening(call);
  }

  private hearPieces(call: Call, pieces: string[]) {
    if (!call.heardPieces.length && !pieces.length) return;
    call.heardPieces = pieces;
    this.host.hearing(pieces.join(" "));
  }

  private async listen(call: Call) {
    const generation = this.callGeneration;
    const isCurrentStep = () =>
      generation === this.callGeneration && call === this.call;
    this.hearPieces(call, []);
    const startingMicrophone = (call.microphone = this.engine.startDictation({
      untilSilence: true,
      hold: true,
      onLevel: (level) => {
        if (!isCurrentStep()) return;
        this.host.level(level);
      },
      onPiece: (piece) => {
        if (isCurrentStep()) this.hearPieces(call, [...call.heardPieces, piece]);
      },
      onSpeech: () => {
        if (isCurrentStep()) call.hasHeardSpeech = true;
      },
      onRecorded: () => {
        if (!isCurrentStep()) return;
        call.state = "transcribing";
        this.startThinking(call);
        this.host.changed();
      },
    }));
    let dictation: Dictation;
    try {
      dictation = await startingMicrophone;
    } catch (error) {
      if (isCurrentStep()) this.muteAfterMicrophoneFailure(call, error);
      return;
    }
    let text: string;
    try {
      text = await dictation.text;
    } catch (error) {
      if (isCurrentStep()) this.muteAfterMicrophoneFailure(call, error);
      return;
    }
    if (!isCurrentStep()) return;
    call.microphone = undefined;
    call.hasHeardSpeech = false;
    const utterance = [...call.heardPieces, text].filter(Boolean).join(" ");
    if (utterance === "" && call.state !== "transcribing")
      return this.muteAfterMicrophoneFailure(
        call,
        new Error(t("voice.noMicrophone")),
      );
    if (!utterance) return this.resumeListening(call);
    this.hearPieces(call, [utterance]);
    if (isFarewell(utterance)) return this.callEnd();
    if (this.host.interceptCallSpeech(utterance))
      return this.resumeListening(call);
    this.takeTurn(call, utterance);
  }

  private takeTurn(call: Call, transcribedSpeech: string) {
    const generation = this.callGeneration;
    const isCurrentStep = () =>
      generation === this.callGeneration && call === this.call;
    call.state = "thinking";
    this.startThinking(call);
    this.host.changed();
    this.runReportingErrors(async () => {
      const answer = await call.core
        .callTurn(transcribedSpeech)
        .catch((error) => {
          if (isCurrentStep()) {
            this.host.toast("error", errorMessage(error));
            this.runReportingErrors(() => this.callEnd());
          }
        });
      if (!isCurrentStep()) return;
      if (answer)
        this.speak(call, answer, {
          sentences: transcribedSpeech ? undefined : 1,
          rowId: this.findSpeechRowId(call, answer),
        });
      else this.resumeListening(call);
    });
  }

  private findSpeechRowId(call: Call, answer: string) {
    if (!call.actorId) return null;
    const trimmedAnswer = answer.trim();
    const recentMessages = call.core.store.messages(
      call.core.conversation.id,
      callTranscriptRows,
      undefined,
      call.actorId,
    );
    const spokenRow = recentMessages.findLast(
      (row) => row.role === "assistant" && row.text.trim() === trimmedAnswer,
    );
    return spokenRow?.id ?? null;
  }

  private speak(
    call: Call,
    text: string,
    { sentences, rowId = null }: { sentences?: number; rowId?: number | null } = {},
  ) {
    this.silenceCall(call);
    const generation = this.callGeneration;
    call.state = "speaking";
    this.host.changed();
    const characterLimit =
      voiceSetting("detail", this.readPreference) === "normal"
        ? spokenCharacterLimits.normal
        : spokenCharacterLimits.short;
    const script = speakable(text, characterLimit, sentences);
    const playback = new CallSpeechPlayback(rowId, script, (caption) =>
      this.host.speech(caption),
    );
    const finishSpeaking = (error?: unknown) => {
      if (generation !== this.callGeneration) return;
      call.speech = undefined;
      playback.stop();
      if (error) this.host.toast("error", errorMessage(error));
      this.resumeListening(call);
    };
    const audio = this.engine.speak(
      script,
      this.spokenLanguageCode(),
      {
        onPiece: (piece) => {
          if (generation === this.callGeneration)
            return playback.startPiece(piece);
        },
      },
    );
    call.speech = { audio, playback };
    void audio.done.then(
      () => this.runReportingErrors(finishSpeaking),
      (error) => this.runReportingErrors(() => finishSpeaking(error)),
    );
  }
}
