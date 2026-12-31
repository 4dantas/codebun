import type { Coordinator } from "../../../../src/application/coordinator";
import { agentName } from "../../../../src/domain/agent-identity";
import { errorMessage, type EngineId, type ModelOption } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { callAgent, type Agent } from "./call-agent";
import { connectCall } from "./call-connection";
import { listen } from "./call-listening";
import { hearPieces, takeTurn } from "./call-replies";
import type { Call, CallRoom } from "./call-state";
import { CallTones } from "./call-tones";
import { waitForToneOrCut, type VoiceRuntime } from "./voice-ports";

const hangupToneLimitMs = 2000;

export interface CallRequest {
  taskId?: string;
  savedAgent: Agent | undefined;
  models: (core: Coordinator, engine: EngineId) => ModelOption[];
}

export class CallLine implements CallRoom {
  call: Call | undefined = undefined;
  generation = 0;
  private previousCallClosing: Promise<unknown> = Promise.resolve();
  readonly tones: CallTones;

  constructor(private readonly runtime: VoiceRuntime) {
    this.tones = new CallTones(runtime, (call) => {
      const generation = this.generation;
      return () => generation === this.generation && call === this.call;
    });
  }

  get host() {
    return this.runtime.host;
  }

  get engine() {
    return this.runtime.engine;
  }

  readPreference(key: string) {
    return this.runtime.readPreference(key);
  }

  spokenLanguageCode() {
    return this.runtime.spokenLanguageCode();
  }

  runReportingErrors(work: () => unknown) {
    this.runtime.runReportingErrors(work);
  }

  endCall() {
    return this.end();
  }

  dial(request: CallRequest) {
    const core = this.host.core();
    const { call, effort } = this.prepareCall(core, request);
    this.call = call;
    this.host.changed();
    this.runReportingErrors(async () => {
      try {
        await connectCall(this, { call, effort, previousCallClosing: this.previousCallClosing });
      } catch (error) {
        if (this.call === call) await this.end();
        throw error;
      }
    });
  }

  private prepareCall(core: Coordinator, { taskId, savedAgent, models }: CallRequest) {
    const discussedTask =
      taskId === undefined
        ? undefined
        : core.tasks.find((task) => task.id === taskId);
    if (taskId !== undefined && !discussedTask)
      throw new Error(t("core.taskNotFound"));
    const engine = savedAgent?.engine ?? core.main.engine;
    const { effort, ...chosenAgent } = callAgent(
      savedAgent,
      engine,
      models(core, engine),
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
    return { call, effort };
  }

  private deliverCallNotice(call: Call) {
    if (call !== this.call || call.state !== "listening") return;
    if (!call.core.callPending() || call.hasHeardSpeech) return;
    this.silenceCall(call);
    takeTurn(this, call, "");
  }

  end(isAppRunning = true) {
    const call = this.call;
    if (!call) return this.previousCallClosing;
    this.call = undefined;
    this.hangUp(call);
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

  private hangUp(call: Call) {
    this.silenceCall(call);
    this.engine.stopRecognition();
    this.engine.stopSpeechEngine();
    call.activeTone?.stop(true);
    call.core.off("callNotice", call.onCallNotice);
    this.host.changed();
  }

  interrupt() {
    const call = this.call;
    if (!call || call.state === "connecting") return;
    const hasPendingTurn = !!call.core.attendant?.busy;
    this.silenceCall(call);
    if (!hasPendingTurn) return this.resumeListening(call);
    const generation = this.generation;
    this.runReportingErrors(async () => {
      try {
        await call.core.interruptCall();
      } catch (error) {
        this.host.toast("error", errorMessage(error));
      } finally {
        if (generation === this.generation && call === this.call)
          this.resumeListening(call);
      }
    });
  }

  mute(muted: boolean) {
    const call = this.call;
    if (!call || call.muted === muted) return;
    call.muted = muted;
    if (call.state !== "listening") return this.host.changed();
    const microphone = call.microphone;
    if (muted && call.hasHeardSpeech && microphone)
      return this.finishRecording(call, microphone);
    if (muted) this.silenceCall(call);
    this.resumeListening(call);
  }

  private finishRecording(call: Call, microphone: NonNullable<Call["microphone"]>) {
    this.runReportingErrors(async () => {
      const dictation = await microphone;
      if (call.microphone === microphone) await dictation.stop();
    });
    this.host.changed();
  }

  silenceCall(call: Call) {
    this.generation++;
    this.host.level(0);
    call.microphone?.then(
      (dictation) => this.runReportingErrors(() => dictation.cancel()),
      () => {},
    );
    call.microphone = undefined;
    call.hasHeardSpeech = false;
    hearPieces(this, call, { pieces: [] });
    call.reply?.stop();
    call.reply = undefined;
    this.tones.stopThinking(call);
  }

  resumeListening(call: Call) {
    call.reply?.stop();
    call.reply = undefined;
    this.tones.stopThinking(call);
    call.state = "listening";
    this.host.changed();
    if (call.core.callPending()) return takeTurn(this, call, "");
    if (!call.muted && !call.microphone)
      this.runReportingErrors(() =>
        listen(this, call).catch((error) =>
          this.host.toast("error", errorMessage(error)),
        ),
      );
  }
}
