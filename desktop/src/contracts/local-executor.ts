import type { TaskResourceLimits } from "../../../src/domain/execution-settings";

export function isThisComputer(target: string) {
  return target === "auto" || target === "local";
}

export interface EnvironmentContext extends Partial<TaskResourceLimits> {
  target?: string;
  localSetupFor?: string;
  projectId: string;
  conversationId: string;
  internet: boolean;
  lan: boolean;
  credentials: boolean;
}

export interface ExecutorContext extends EnvironmentContext {
  engine: string;
}

export interface EnvironmentSetupRequest {
  context: EnvironmentContext;
  engines: string[];
  revision?: string;
  allowSharedKernel?: boolean;
  restoreImage?: boolean;
}

export interface EnvironmentLoginRequest {
  context: EnvironmentContext;
  engine: string;
  revision: string;
}

export interface ExecutorChoices {
  runtime?: "krun" | "crun";
  image?: string;
  network?: string;
  secret?: string;
}

export interface ExecutorSetupRequest {
  context: ExecutorContext;
  choices: ExecutorChoices;
  revision?: string;
}

export interface AutomaticExecutorRequest {
  context: ExecutorContext;
  allowSharedKernel?: boolean;
  replaceKey?: boolean;
  restoreImage?: boolean;
  ticket?: string;
  apiKey?: string;
}

type ExecutorSetupStatus =
  | "connection"
  | "missing"
  | "install"
  | "installFailed"
  | "machine"
  | "conflict"
  | "unavailable"
  | "sharedKernel"
  | "buildFailed"
  | "testFailed"
  | "apiKey";

type ExecutorAccessStatus =
  | "keyFailed"
  | "loginFailed"
  | "changed"
  | "invalid";

type ExecutorResourceStatus =
  | "podman"
  | "runtime"
  | "image"
  | "network"
  | "secret"
  | "permissions"
  | "ready";

export interface LocalExecutorReport {
  agents?: string[];
  installed?: string[];
  accounts?: string[];
  keys?: string[];
  failedEngine?: string;
  requiresUpdate?: boolean;
  requiresSharedKernel?: boolean;
  automatic?: boolean;
  reason?: string;
  runtime?: "krun" | "crun";
  managed?: boolean;
  platform?: string;
  architecture?: string;
  canRestore?: boolean;
  resources?: TaskResourceLimits;
  installer?: string;
  ticket?: string;
  revision?: string;
  status: ExecutorSetupStatus | ExecutorAccessStatus | ExecutorResourceStatus;
  images?: string[];
  networks?: string[];
  secrets?: string[];
  runtimes?: string[];
}
