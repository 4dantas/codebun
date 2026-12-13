import type { TaskKind, Tier } from "./models/types";
import type { Review } from "./review-findings";

export const engines = ["codex", "claude", "antigravity", "cursor"] as const;
export type BuiltinEngineId = (typeof engines)[number];
export const registryEnginePrefix = "acp:";
export type RegistryEngineId = `acp:${string}`;
export type EngineId = BuiltinEngineId | RegistryEngineId;
export const registryEnginePattern = /^acp:[a-z0-9][a-z0-9._-]{0,63}$/;
export const enginesWithProgressiveTools: readonly EngineId[] = ["codex", "cursor", "antigravity"];
export type Mode = "goal" | "plan" | "auto" | "code";
export interface ModelOption {
  id: string;
  name: string;
  description?: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
  supportsThinking?: boolean;
}
export interface RunSettings {
  effort?: string;
  ultracode?: boolean;
}
export type GoalStepStatus = "pending" | "in_progress" | "done" | "blocked";
export interface GoalStep {
  id: string;
  title: string;
  status: GoalStepStatus;
  note?: string;
}
export interface PlanProposal {
  id: string;
  summary: string;
  recommendedMode: "auto" | "goal";
  goalObjective?: string;
  steps?: GoalStep[];
  createdAt: string;
}
export interface GoalState {
  objective: string;
  status: "active" | "paused" | "complete" | "blocked";
  evidence?: string;
  turns: number;
  startedAt?: string;
  steps?: GoalStep[];
  readinessChecked?: boolean;
}
export interface UsageWindow {
  name: string;
  usedPercent?: number;
  remaining?: number;
  limit?: number;
  unit?: string;
  resetsAt?: string;
}
export interface AgentUsage {
  engine: EngineId;
  status: "available" | "unavailable" | "login-required" | "error";
  checkedAt: string;
  windows: UsageWindow[];
  summary?: string;
  source?: string;
  session?: Usage;
}
export type TaskState =
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";
export const terminalStates: TaskState[] = [
  "completed",
  "failed",
  "cancelled",
  "unknown",
];
export const settledStates: TaskState[] = ["completed", "failed", "cancelled"];
export interface RootFolder {
  id: string;
  name: string;
  path: string;
  available: boolean;
  repository?: string;
}
export interface SavedWorkspaceFolder {
  path: string;
  name?: string;
}
export interface Workspace {
  id: string;
  name: string;
  source?: string;
  folders: RootFolder[];
  activeRootId: string;
}
export interface Availability {
  agents?: EngineId[];
  models?: Partial<Record<EngineId, string[]>>;
}
export interface Conversation {
  id: string;
  workspace: Workspace;
  title: string;
  engine: EngineId;
  mode: Mode;
  model?: string;
  effort?: string;
  ultracode?: boolean;
  availability?: Availability;
  goal?: GoalState;
  generation: number;
  createdAt: string;
}
export interface Message {
  id: number;
  conversationId: string;
  actorId: string;
  role: "user" | "assistant" | "system" | "tool" | "reasoning" | "activity";
  text: string;
  engine?: EngineId;
  sender?: { id: string; name: string; engine: EngineId; model?: string; effort?: string; reply?: import("./reply-metrics").ReplyMetrics };
  recordedAt: string;
}
export interface Task {
  id: string;
  name?: string;
  conversationId: string;
  parentId: string;
  engine: EngineId;
  model?: string;
  task?: TaskKind;
  tier?: Tier;
  routeReason?: string;
  routeTier?: Tier;
  tierReason?: string;
  shadowRoute?: { engine: EngineId; model?: string; reason: string };
  routeInput?: { engine?: EngineId; avoid?: EngineId[]; avoidFamilies?: string[] };
  retryOf?: string;
  escalatedFrom?: string;
  escalatedTo?: string;
  outcome?: TaskOutcome;
  effort?: string;
  timeoutMs?: number;
  group?: string;
  discarded?: boolean;
  rootId: string;
  prompt: string;
  depth: number;
  state: TaskState;
  editing: boolean;
  awaitingAuthentication?: boolean;
  dispatched?: boolean;
  generation: number;
  nativeId?: string;
  result?: string;
  error?: string;
  changeSet?: ChangeSet;
  review?: Review;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
}
export interface TaskOutcome {
  verdict: "success" | "failure" | "tainted" | "unverified";
  reason: string;
  verifier?: { command: string; passed: boolean };
  taint?: string[];
  evaluatedAt: string;
}
export interface ChangeSet {
  id: string;
  repository: string;
  originRoot: string;
  worktree: string;
  executionRoot: string;
  baseline: string;
  resultCommit?: string;
  patch?: string;
  filesChanged?: number;
  linesAdded?: number;
  linesRemoved?: number;
  setupLog?: string;
  worktreeFinishLog?: string;
  didWorktreeFinishFail?: boolean;
  status: "pending" | "applied" | "conflict" | "unknown" | "discarded";
  conflicts?: string[];
  error?: string;
}
export interface Capabilities {
  resume: boolean;
  multiRoot: boolean;
  mcp: boolean;
  plan: boolean;
  models: string[];
  modelOptions?: ModelOption[];
  selectedModel?: string;
  effort?: string;
  ultracode?: boolean;
  nativeSubagents: boolean;
}
export interface Probe {
  engine: EngineId;
  executable?: string;
  version?: string;
  available: boolean;
  authenticated?: boolean;
  auth: string;
  error?: string;
  capabilities?: Partial<Capabilities>;
}
export interface UsageTotals {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
}
export type UsageSource = "measured" | "cumulative" | "estimated";
export interface Usage extends UsageTotals {
  cumulative?: boolean;
  estimated?: boolean;
  source?: UsageSource;
  contextTokens?: number;
  contextWindow?: number;
  models?: Record<string, UsageTotals>;
  engine?: EngineId;
  model?: string;
  effort?: string;
  nativeId?: string;
}
export interface UsageRecord {
  version: 2;
  engine: EngineId;
  projectId: string;
  model?: string;
  effort?: string;
  nativeId?: string;
  source: UsageSource;
  delta: UsageTotals;
  sessionTotal: UsageTotals;
  models?: Record<string, UsageTotals>;
  modelTotals?: Record<string, UsageTotals>;
  contextTokens?: number;
  contextWindow?: number;
  approximate: boolean;
}
export interface Permission {
  id: string;
  actorId: string;
  title: string;
  detail: string;
  kind?: "secret";
  questions?: Question[];
}
export interface Question {
  question: string;
  header?: string;
  options?: string[];
  descriptions?: (string | undefined)[];
  multiple?: boolean;
  allowsOtherAnswer?: boolean;
}
export type PermissionAnswer = {
  allow: boolean;
  secret?: string;
  text?: string;
  answers?: Record<string, string>;
};
export type EngineEvent =
  | { type: "text"; text: string }
  | { type: "image"; path: string }
  | { type: "session"; id: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool";
      id: string;
      title: string;
      state: string;
      detail?: string;
      kind?: ToolKind;
      target?: string;
      targetIsAgent?: boolean;
      server?: string;
      progress?: string;
      path?: string;
      line?: number;
    }
  | { type: "usage"; usage: Usage }
  | { type: "plan"; text: string }
  | { type: "notice"; text: string }
  | { type: "compacted" }
  | { type: "fileWrite"; sessionId: string; path: string; before: string | null; after: string }
  | {
      type: "subagent";
      id: string;
      name?: string;
      title: string;
      state: NativeAgentState;
      detail?: string;
      background?: boolean;
    };
export interface AgentFileWrite {
  conversationId: string;
  actorId: string;
  taskId?: string;
  sessionId: string;
  path: string;
  before: string | null;
  after: string;
  turnStartedAt?: number;
  at: number;
}
export type NativeAgentState = "running" | "completed" | "failed" | "cancelled";
export interface NativeAgent {
  id: string;
  actorId: string;
  engine: EngineId;
  name?: string;
  title: string;
  state: NativeAgentState;
  detail?: string;
  background?: boolean;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
}
export interface EventData {
  tool: Omit<Extract<EngineEvent, { type: "tool" }>, "targetIsAgent"> & { engine?: EngineId; projectId?: string };
  plan: Extract<EngineEvent, { type: "plan" }>;
  usage: UsageRecord;
  session: {
    version?: 2;
    engine: EngineId;
    id: string;
    capabilities?: Capabilities;
    probe?: Probe;
    cwd?: string;
    origin?: string;
    projectId?: string;
  };
  switch: { from: EngineId; to: EngineId; generation: number };
  goal: GoalState;
  error: { version?: 2; message: string; state: string; engine?: EngineId; projectId?: string };
  subagent: NativeAgent & { version: 2; projectId: string; nativeId?: string };
  permission: {
    version: 2;
    id: string;
    phase: "asked" | "answered";
    engine: EngineId;
    projectId: string;
    isQuestion: boolean;
    allow?: boolean;
  };
  task: Pick<Task, "name" | "engine" | "model" | "effort" | "rootId" | "parentId" | "state" | "editing" | "depth" | "nativeId" | "startedAt" | "completedAt" | "task" | "tier" | "routeReason" | "routeTier" | "retryOf" | "escalatedFrom"> & { version: 2; outcome?: TaskOutcome["verdict"] };
  call: {
    version: 2;
    phase: "started" | "ended";
    engine: EngineId;
    projectId: string;
    startedAt: string;
    completedAt?: string;
  };
  dictation: {
    version: 2;
    startedAt: string;
    completedAt: string;
    characters: number;
    outcome: "completed" | "empty" | "cancelled" | "failed";
  };
}
export type EventKind = keyof EventData;
export type StoredEvent<K extends EventKind = EventKind> = K extends EventKind ? {
  id: number;
  conversationId: string;
  actorId: string;
  kind: K;
  data: EventData[K];
  at: string;
} : never;
export interface EventSink {
  emit(event: EngineEvent): void;
  ask(permission: Omit<Permission, "actorId">): Promise<PermissionAnswer>;
}
export interface BridgeConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}
export type CodebunInvocation = Pick<BridgeConfig, "command" | "args">;
export interface PortableMcp {
  type: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}
export interface SessionOptions {
  actorId: string;
  cwd: string;
  originCwd: string;
  roots: string[];
  mode: Mode;
  model?: string;
  effort?: string;
  ultracode?: boolean;
  resume?: string;
  bridge?: BridgeConfig;
  mcp?: Record<string, PortableMcp>;
  instructions: string;
  readOnly?: boolean;
  canReadWorkspace?: boolean;
  rtk?: string;
  rtkDirectory?: string;
}
export interface TurnResult {
  text: string;
  status: "completed" | "cancelled";
}
export interface NativeResource {
  kind: "skill" | "agent" | "plugin" | "mcp" | "command";
  name: string;
  path?: string;
  origin: string;
  status: string;
  description?: string;
  command?: string;
}
export interface NativeSession {
  id: string;
  engine: EngineId;
  capabilities: Capabilities;
  inspect?(kind: NativeResource["kind"]): Promise<NativeResource[]>;
  readUsage?(): Promise<AgentUsage>;
  listModels?(): Promise<ModelOption[]>;
  turn(prompt: string): Promise<TurnResult>;
  steer?(text: string): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}
export interface EngineAdapter {
  id: EngineId;
  probe(): Promise<Probe>;
  readUsage?(cwd: string): Promise<AgentUsage>;
  listModels?(cwd: string): Promise<ModelOption[]>;
  seedModels?(cwd: string): Promise<ModelOption[]>;
  open(options: SessionOptions, sink: EventSink): Promise<NativeSession>;
}
export type ToolKind =
  | "read"
  | "search"
  | "list"
  | "run"
  | "edit"
  | "write"
  | "web"
  | "delegate"
  | "other";
export interface ToolStep {
  title: string;
  state: string;
  kind?: ToolKind;
  target?: string;
  detail?: string;
  server?: string;
  progress?: string;
}
export interface ToolActivity extends ToolStep {
  durationMs?: number;
  path?: string;
  line?: number;
}
export type Attachment =
  | { id: string; kind: "text"; name: string; text: string }
  | { id: string; kind: "file"; name: string; path: string };
export interface QueuedMessage {
  id: string;
  text: string;
  draft?: string;
  attachments?: Attachment[];
  questionId?: string;
  displayedMessageId?: number;
}
export type Delegation = "auto" | EngineId;
export function isBuiltinEngine(engine: string): engine is BuiltinEngineId {
  return engines.includes(engine as BuiltinEngineId);
}
export function isRegistryEngine(engine: string): engine is RegistryEngineId {
  return registryEnginePattern.test(engine);
}
export function registryEngineId(registryAgentId: string): RegistryEngineId {
  return `${registryEnginePrefix}${registryAgentId}`;
}
export function isEngine(engine: string): engine is EngineId {
  return isBuiltinEngine(engine) || isRegistryEngine(engine);
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class OutcomeUnknownError extends Error {}
