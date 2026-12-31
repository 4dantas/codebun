import type {
  ComputerAction,
  ComputerControlState,
  ComputerScreenshot,
  ScreenSummary,
} from "../domain/computer-control/types";

export type ComputerActionOutcome =
  | (ComputerScreenshot & { note?: string; screen?: number; screens?: ScreenSummary[] })
  | { released: true };

export interface ComputerControl {
  canUse(actorId: string): boolean;
  perform(actorId: string, action: ComputerAction): Promise<ComputerActionOutcome>;
  state(): ComputerControlState | undefined;
  dispose(): void;
}
