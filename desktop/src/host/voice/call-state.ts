import type { Coordinator } from "../../../../src/application/coordinator";
import type { Tone } from "../../../../src/adapters/voice/tones";
import type { Dictation } from "../../../../src/adapters/voice/voice";
import type { VoiceState } from "../../contracts/protocol";
import type { Agent } from "./call-agent";
import type { CallReply } from "./call-reply";
import type { CallTones } from "./call-tones";
import type { VoiceRuntime } from "./voice-ports";

export interface Call {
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
  hearing?: string;
  reply?: CallReply;
  lastAcknowledgment?: string;
  activeTone?: Tone;
  feedbackTone?: Tone;
  thinkingTimer?: ReturnType<typeof setTimeout>;
  onCallNotice: () => void;
}

export interface CallRoom extends VoiceRuntime {
  readonly tones: CallTones;
  readonly call: Call | undefined;
  readonly generation: number;
  endCall(): Promise<unknown>;
  silenceCall(call: Call): void;
  resumeListening(call: Call): void;
}

export const callTimings = {
  ringWait: 300,
  answerWait: 400,
  thinkAfter: 180,
  acknowledgeAfter: 420,
  thinkEvery: 2000,
};

export const callTranscriptRows = 200;
