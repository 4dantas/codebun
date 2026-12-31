export { loginPreference, readAutopilotSettings } from "../../../../src/domain/autopilot/settings";
export { getWorkspaceScopeId } from "../../../../src/domain/workspace-scope";
export { autopilotIdleMinutes, autopilotMemoryLimits, type AutopilotSettings } from "../../../../src/domain/autopilot/types";

import type { ComputerControlMode } from "../../../../src/domain/computer-control/types";
import type {
  DelegateBucket,
  Metrics,
  MetricsFilter,
  ModelBucket,
  OutcomeBucket,
  ToolBucket,
  UsageBucket,
} from "../../../../src/domain/metrics";
import type { RtkDay, RtkSavings, RtkSavingsReport } from "../../../../src/domain/rtk";
import type {
  Conversation,
  EngineId,
  Locale,
  Message,
  Task,
  TaskState,
  ToolKind,
  Workspace,
} from "../../contracts/protocol";
import type { EventMap, RequestMap } from "./manifest";

export {
  isComputerControlSupported,
  readComputerControlMode,
  isDesktopShared,
} from "../../../../src/domain/computer-control/settings";

export { GitHubAccessError } from "../../../../src/domain/github-account";

export type {
  ComputerControlMode,
  Conversation,
  DelegateBucket,
  EngineId,
  Locale,
  Message,
  Metrics,
  MetricsFilter,
  ModelBucket,
  OutcomeBucket,
  RtkDay,
  RtkSavings,
  RtkSavingsReport,
  Task,
  TaskState,
  ToolBucket,
  ToolKind,
  UsageBucket,
  Workspace,
};

export interface BackgroundInput {
  workspace: string;
  rootId?: string;
  prompt: string;
  sessionId?: string;
  title?: string;
  instructions?: string;
  mode?: "auto" | "plan" | "goal";
  signal?: AbortSignal;
  beforeDispatch?(sessionId: string): void | { instructions: string };
}

export interface BackgroundResult {
  id: string;
  completion?: Promise<void>;
}

export class BackgroundFullError extends Error {
  readonly code = "BACKGROUND_FULL";

  constructor(message: string) {
    super(message);
    this.name = "BackgroundFullError";
  }
}

export class SessionOwnershipError extends Error {
  readonly code = "SESSION_OWNED";

  constructor(message: string) {
    super(message);
    this.name = "SessionOwnershipError";
  }
}

export interface SessionReader {
  current(): Conversation;
  messages(limit?: number): Message[];
  tasks(): Task[];
  onChange(listener: () => void): () => void;
}

export interface BackgroundWork {
  background(input: BackgroundInput): Promise<BackgroundResult>;
}

export interface HostContext<E extends EventMap<E> = EventMap> extends BackgroundWork {
  readonly id: string;
  enabled(): boolean;
  callback?(work: () => unknown): void;
  root(): string;
  workspace(): Workspace;
  githubAccess?(folder: string): {
    isDisabled: boolean;
    gitEnvironment: Record<string, string>;
    apiEnvironment?(): Promise<Record<string, string>>;
  };
  locale(): Locale;
  preference(key: string): string | undefined;
  setPreference(key: string, value: string): void;
  comparePreference(key: string, expected: string | undefined, value: string, related?: Record<string, string>): boolean;
  readFile(path: string): Promise<string | undefined>;
  keepAlive(): () => void;
  worktreeTasks(path: string): Task[];
  recordGitRefresh?(sample: import("../../../../src/domain/performance").GitRefresh & { projectId: string }): void;
  metrics(filter?: MetricsFilter): Promise<Metrics>;
  rtkSavings(): Promise<RtkSavingsReport>;
  readOnlyTurn(prompt: string, instructions: string): Promise<string>;
  conversation: SessionReader;
  emit<K extends keyof E & string>(name: K, payload: E[K]): void;
  toast(kind: "info" | "error", text: string): void;
  exec(
    command: string[],
    options?: {
      cwd?: string;
      timeoutMs?: number;
      env?: Record<string, string>;
      input?: string;
      onOutput?: (stream: "stdout" | "stderr", text: string) => void;
    },
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  watch(path: string, listener: (paths: string[]) => void): () => void;
  spawn(command: string[], options?: { cwd?: string; env?: Record<string, string> }): Child;
  trash(path: string): Promise<void>;
  which(name: string): string | undefined;
  didCommandSucceed(command: string[]): boolean;
  hold(): () => void;
}

export interface Child {
  write(data: string | Uint8Array): void;
  onData(listener: (chunk: Uint8Array) => void): void;
  onExit(listener: (code: number | null, stderr: string) => void): void;
  kill(): void;
}

export type Handlers<R extends RequestMap<R>> = {
  [K in keyof R]: (input: R[K]["input"]) => R[K]["output"] | Promise<R[K]["output"]>;
};

export interface Service<R extends RequestMap<R> = RequestMap> {
  handlers: Handlers<R>;
  dispose?(): void | Promise<void>;
}

export type FeatureService<
  R extends RequestMap<R> = RequestMap,
  E extends EventMap<E> = EventMap,
> = (context: HostContext<E>) => Service<R> | Promise<Service<R>>;
