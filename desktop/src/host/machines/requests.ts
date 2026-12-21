import type { ExecutionJob } from "../execution/job";
import type { AccountLogin } from "../execution/account-container";

export interface ProbeSubjects {
  image?: string;
  volume?: string;
  images?: string[];
  volumes?: string[];
}

export const DIRECT_TASK_ENGINES = ["codex", "claude", "opencode"] as const;

export interface AgentProgram {
  engine: string;
  binary: string;
  configDirectory?: string;
  statusArgs?: string[];
}

export interface RtkSetup {
  engine: string;
  binary: string;
  configDirectory: string;
  initArgs: string[];
}

export type MachineRequest =
  | { action: "agents"; agents: AgentProgram[] }
  | { action: "installAgent"; agent: AgentProgram; install: string; installWithoutNpm?: string }
  | { action: "installRtk"; setups: RtkSetup[] }
  | { action: "recover"; receipt: string }
  | { action: "display"; screen: string }
  | ({ action: "probe" | "prepare" } & ProbeSubjects)
  | { action: "image"; engines: string[] }
  | { action: "login"; login: AccountLogin }
  | { action: "browser" }
  | {
      action: "workInDirectory";
      directory: string;
      engine: string;
      prompt: string;
      readOnly: boolean;
      receipt?: string;
    }
  | { action: "cancel"; receipt: string }
  | {
      action: "execute";
      receipt?: string;
      job: ExecutionJob & { healthCheck?: boolean };
      image: string;
      runtime: "krun" | "crun";
      apiKey?: string;
      account?: string;
    };
