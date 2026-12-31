import { callTimings, type Call } from "./call-state";
import { waitForToneOrCut, type VoiceRuntime } from "./voice-ports";

const feedbackToneLimitMs = 1000;

export class CallTones {
  constructor(
    private readonly runtime: VoiceRuntime,
    private readonly watchRound: (call: Call) => () => boolean,
  ) {}

  stopFeedback(call: Call) {
    call.feedbackTone?.stop(true);
    call.feedbackTone = undefined;
  }

  playFeedback(call: Call, name: "thinking" | "listening") {
    this.stopFeedback(call);
    const tone = (call.feedbackTone = this.runtime.engine.tone(name));
    this.runtime.runReportingErrors(async () => {
      await waitForToneOrCut(tone, feedbackToneLimitMs);
      if (call.feedbackTone === tone) call.feedbackTone = undefined;
    });
  }

  startThinking(call: Call, delayMs = callTimings.thinkAfter) {
    if (call.thinkingTimer) return;
    this.stopFeedback(call);
    const isCurrentRound = this.watchRound(call);
    const scheduleThinkingTone = (wait: number) => {
      call.thinkingTimer = setTimeout(
        () =>
          this.runtime.runReportingErrors(() => {
            if (!isCurrentRound()) return;
            scheduleThinkingTone(callTimings.thinkEvery);
            this.playFeedback(call, "thinking");
          }),
        wait,
      );
    };
    scheduleThinkingTone(delayMs);
  }

  stopThinking(call: Call) {
    this.stopFeedback(call);
    clearTimeout(call.thinkingTimer);
    call.thinkingTimer = undefined;
  }
}
