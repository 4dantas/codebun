import type { ComputerInput } from "../../../src/domain/computer-control/types";
import type { ControlPermissionAnswer } from "./computer-control";

export type AutopilotSetupStatus =
  | "unsupported"
  | "missingPodman"
  | "needsInstall"
  | "needsSharedKernelConsent"
  | "installing"
  | "failed"
  | "ready";

export type AutopilotInstallStage = "runtime" | "image" | "test";

export interface AutopilotSetup {
  status: AutopilotSetupStatus;
  stage?: AutopilotInstallStage;
  isolation?: "microVm" | "sharedKernel";
  installedBytes?: number;
  failure?: string;
}

export type AutopilotFrame =
  | { state: "waiting" | "closed" }
  | { state: "live"; sequence: number; width: number; height: number; jpeg?: string };

export type PersonInput =
  | Pick<Extract<ComputerInput, { type: "click" }>, "type" | "x" | "y" | "button" | "count">
  | Pick<Extract<ComputerInput, { type: "drag" }>, "type" | "x" | "y" | "toX" | "toY">
  | Pick<Extract<ComputerInput, { type: "scroll" }>, "type" | "x" | "y" | "deltaX" | "deltaY">
  | Pick<Extract<ComputerInput, { type: "text" }>, "type" | "text">
  | Pick<Extract<ComputerInput, { type: "key" }>, "type" | "keys">;

export type AutopilotControl = "pause" | "resume" | "stop" | "takeControl" | "returnControl" | "manual";

export interface AutopilotCommands {
  autopilotFrame(input: { screenId: string; after?: number }): AutopilotFrame;
  autopilotInput(input: { screenId: string; input: PersonInput }): void;
  autopilotSet(input: { screenId: string; action: AutopilotControl }): void;
  autopilotAnswer(input: ControlPermissionAnswer): void;
  autopilotSetup(): AutopilotSetup;
  autopilotInstall(input: { allowsSharedKernel?: boolean }): AutopilotSetup;
  autopilotUninstall(): AutopilotSetup;
}
