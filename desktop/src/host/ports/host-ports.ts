import type { PublicModelSource } from "../../../../src/application/public-models";
import type { loginCommand } from "../../../../src/adapters/auth/native";
import type { LightpandaOptions } from "../../../../src/adapters/browser/lightpanda";
import type { CodegraphOptions } from "../../../../src/adapters/codegraph";
import type { RegistryAgentsOptions } from "../../../../src/adapters/engines/registry/registry-agents";
import type { EngineAdapter, EngineId } from "../../../../src/domain/types";
import type { AgentUpdate, AppUpdate } from "../../../../src/domain/updates";
import type { RtkOptions } from "../../../../src/adapters/rtk";
import type { HostFeature } from "../../features/registry.host";
import type {
  CommandInput,
  CommandName,
  CommandResult,
  Events,
} from "../../contracts/protocol";
import type { VoiceEngine } from "../voice/voice";
import type { AgentUpdateActivity } from "../services/agent-update-activity";

export const recentsKey = "desktop:recent-workspaces";
export const projectsKey = "desktop:projects";
export const notificationsKey = "desktop:notifications";
export const workspaceKey = "desktop:last-workspace";

import type { TerminalInfo } from "../../contracts/protocol";

export interface NotificationSink {
  publish(notification: { title: string; body: string }): void;
}

export interface TerminalSpec {
  command: string[];
  environment?: NodeJS.ProcessEnv;
  cwd: string;
  title: string;
  kind: TerminalInfo["kind"];
  engine?: TerminalInfo["engine"];
  rootId?: string;
  workspaceId?: string;
  commandId?: string;
  hidden?: boolean;
  cols?: number;
  rows?: number;
}

export interface TerminalPort {
  list(workspaceId?: string): TerminalInfo[];
  open(options: TerminalSpec): { terminal: TerminalInfo; exited: Promise<number> };
  attach(id: string, workspaceId?: string): string;
  reveal(id: string, workspaceId?: string): boolean;
  write(id: string, data: string, workspaceId?: string): void;
  resize(id: string, cols: number, rows: number, workspaceId?: string): void;
  close(id: string, workspaceId?: string): void;
  closeAll(): void;
}

export type TerminalFactory = (
  onData: (id: string, data: string, workspaceId?: string) => void,
  onChange: () => void,
) => TerminalPort;

export interface HostOptions {
  remoteAssets?: string;
  version: string;
  invocation: { command: string; args: string[] };
  emit<K extends keyof Events>(name: K, payload: Events[K]): void;
  pickFolder(): Promise<string | undefined>;
  pickFiles(): Promise<string[]>;
  window(action: "minimize" | "maximize" | "close"): void;
  openExternal(url: string): boolean | void;
  newWindow(path?: string, resume?: string): void | Promise<void>;
  reportError?: (operation: string, error: unknown, sessionId?: string) => void;
  notifications?: NotificationSink;
  terminals?: TerminalFactory;
  updates?: {
    activity?: AgentUpdateActivity;
    available(engines: EngineId[]): Promise<AgentUpdate[]>;
    install(engines: EngineId[], say: (text: string) => void): Promise<void>;
  };
  appUpdates?: {
    available(): Promise<AppUpdate | undefined>;
    install(version: string, say: (text: string) => void, workspace?: string): Promise<void>;
  };
  publicModels?: PublicModelSource;
  statePath?: string;
  native?: Record<EngineId, EngineAdapter>;
  workspace?: string;
  launchDirectory?: string;
  welcome?: boolean;
  resume?: string;
  loginCommand?: typeof loginCommand;
  installCommand?: (engine: EngineId, command: string) => string[];
  rtk?: RtkOptions;
  browser?: LightpandaOptions;
  codegraph?: CodegraphOptions;
  registryAgents?: RegistryAgentsOptions;
  voice?: Partial<VoiceEngine>;
  plugins?: HostFeature[];
  trash?: (path: string) => Promise<void>;
}

export type Handlers = {
  [K in CommandName]: (
    input: CommandInput<K>,
  ) => CommandResult<K> | Promise<CommandResult<K>>;
};
