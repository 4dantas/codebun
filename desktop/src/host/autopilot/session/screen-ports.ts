import type { AutopilotSettings, AutopilotState } from "../../../../../src/domain/autopilot/types";
import type { AutomaticPermissions } from "../../computer-control/automatic-permissions";
import type { Permission, PermissionAnswer } from "../../../../../src/domain/types";
import { type ScreenVms } from "../screen-vm";
import { type AutopilotClock } from "./clock";


export interface AutopilotSessionPorts {
  vms: ScreenVms;
  clock: AutopilotClock;
  screenId: string;
  screenName?: string;
  startNote?: string;
  actorId: string;
  conversationId: string;
  agent: Pick<AutopilotState, "agent" | "engine">;
  settings: AutopilotSettings;
  allowsInternet(): boolean;
  loginProfileId?: string;
  workingDirectory(): string;
  exportDirectory: string;
  automatic: AutomaticPermissions;
  requestPermission(request: Omit<Permission, "actorId">): Promise<PermissionAnswer>;
  findPermission(id: string): Permission | undefined;
  denyPermission(id: string): void;
  dismissSecretRequest(): void;
  releaseIdleScreen(): Promise<boolean>;
  changed(): void;
  ended(): void;
}

export interface Handover {
  request: string;
  wasAccepted: boolean;
  returned: ReturnType<typeof Promise.withResolvers<void>>;
}

export interface SecretRequest {
  cancellation: AbortController;
  filling?: Promise<void>;
}
