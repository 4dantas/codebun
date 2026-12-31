import type { AutopilotCommandReport } from "../../../../src/ports/autopilot";
import type { ComputerScreenshot } from "../../../../src/domain/computer-control/types";
import type { AutopilotSetup } from "../../contracts/autopilot";
import type { GuestPage } from "../../contracts/autopilot-channel";
import type { OpenComputerHelper } from "../computer-control/helper-process";

export interface ScreenVmOptions {
  memoryLimitMiB: number;
  allowsInternet(): boolean;
  loginProfileId?: string;
  signal: AbortSignal;
}

export interface SecretFill {
  origin: string;
  selector: string;
  secret: string;
  submits: boolean;
}

export interface ScreenVm {
  readonly ended: AbortSignal;
  readonly openHelper: OpenComputerHelper;
  watch(showFrame: (frame: ComputerScreenshot) => void): () => void;
  openPage(url: string): Promise<GuestPage>;
  readPage(): Promise<GuestPage>;
  run(command: { script: string; isBackground: boolean; timeoutMs: number }): Promise<AutopilotCommandReport>;
  importFiles(files: Record<string, string>): Promise<{ directory: string }>;
  exportFile(path: string): Promise<Uint8Array>;
  inspectField(field: Pick<SecretFill, "origin" | "selector">): Promise<void>;
  fillSecret(fill: SecretFill): Promise<void>;
  stop(): Promise<void>;
}

export type ScreenRefusal = { reason: "memory"; availableMiB: number; neededMiB: number };

export class ScreenVmMemoryError extends Error {
  constructor(readonly refusal: ScreenRefusal) {
    super(`Autopiloto needs ${refusal.neededMiB} MiB of free memory and only ${refusal.availableMiB} MiB is free, counting what the other screens may still use. Continue with work that does not need a new screen.`);
  }
}

export interface ScreenVms {
  setup(): Promise<AutopilotSetup>;
  install(options: { allowsSharedKernel?: boolean }): Promise<AutopilotSetup>;
  uninstall(): Promise<AutopilotSetup>;
  findOutdatedInstallation(): Promise<{ allowsSharedKernel: boolean } | undefined>;
  isMemoryLow(): Promise<boolean>;
  start(options: ScreenVmOptions): Promise<ScreenVm>;
  removeLeftovers(): Promise<void>;
  forgetLogins(loginProfileId: string): Promise<void>;
  onSetupChange(showChange: () => void): () => void;
}
