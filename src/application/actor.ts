import type { EngineId, Message, NativeSession, Task, ToolActivity } from "../domain/types";

export interface ToolActivityRow {
  messageId: number;
  startedAt?: number;
  step: ToolActivity;
}

export interface Actor {
  id: string;
  name?: string;
  engine: EngineId;
  generation: number;
  depth: number;
  machineName?: string;
  session?: NativeSession;
  sessionRoots?: string[];
  managedMcpNames?: string[];
  pendingMcpChanges?: Set<string>;
  busy?: Promise<void>;
  stopRequested?: boolean;
  task?: Task;
  text: string;
  segment?: {
    id: number;
    role: "assistant" | "reasoning";
    text: string;
    savedLength: number;
    sender: NonNullable<Message["sender"]>;
  };
  toolActivityRows?: Map<string, ToolActivityRow>;
  startedAt?: number;
  orchestration?: string;
  attemptedSuccessor?: string;
  conversationContext?: { session: NativeSession; digest: string };
  inbox: string[];
  pendingReports?: Map<string, string>;
  state: string;
  needsHandoff?: boolean;
  handoffAfter?: number;
  compactions?: number;
  goalContext?: { session: NativeSession; digest: string };
  metrics?: {
    projectId: string;
    cwd: string;
    origin: string;
    nativeId?: string;
    model?: string;
    effort?: string;
  };
  callStartedAt?: string;
  spokenTurn?: { shouldEndCall: boolean };
  sideQuestion?: boolean;
  forwardedQuestionCount?: number;
  callTarget?: string;
  pendingCallQuestionIds?: string[];
}
