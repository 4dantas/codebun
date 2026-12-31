import type {
  MachineAgent,
  MachineRtk,
} from "../../../src/domain/execution-settings";

export type { MachineAgent, MachineRtk };

export interface MachineConnection {
  address: string;
  password?: string;
  prepareRuntime?: boolean;
  user?: string;
  port?: string;
  name?: string;
}

export interface VirtualEnvironmentRequest {
  kind: "virtual";
  name: string;
}

export interface MachineAgentsReport {
  status:
    | "ready"
    | "installFailed"
    | "installTimedOut"
    | "agentNotFound"
    | "updateUnchanged"
    | "rtkFailed"
    | "loginFailed"
    | MachineReport["status"];
  agents?: MachineAgent[];
  rtk?: MachineRtk;
  failedEngine?: string;
  detail?: string;
  readAt?: number;
}

type MachineConnectionStatus =
  | "connected"
  | "offline"
  | "untrusted"
  | "denied"
  | "vaultUnavailable"
  | "sshMissing"
  | "bunMissing"
  | "runtimeUnsupported"
  | "runtimeDownloadFailed"
  | "runtimeInstallFailed"
  | "workerFailed"
  | "timedOut"
  | "refused"
  | "unknownHost";

type MachineRegistrationStatus =
  | "invalid"
  | "invalidClient"
  | "duplicate"
  | "inUse"
  | "archived"
  | "cancelled"
  | "saveFailed";

export interface MachineReport {
  status: MachineConnectionStatus | MachineRegistrationStatus;
  id?: string;
  browser?: boolean;
  executor?: boolean;
  podman?: boolean;
  cpus?: number;
  freeMiB?: number;
  latencyMs?: number;
  checkedAt?: number;
}
