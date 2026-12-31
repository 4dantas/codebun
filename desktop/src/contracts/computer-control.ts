import type { ComputerScreenshot, PointerButton, SharedMonitor } from "../../../src/domain/computer-control/types";

export type UnchangedScreenPart = "nothing" | "target" | "screen";

export type ComputerHelperRequest =
  | { command: "start"; agent?: string; avatarSeed?: string; sharesDesktop?: boolean }
  | { command: "screenshot"; screen: number }
  | ({ mustStayUnchanged: UnchangedScreenPart } & (
      | { command: "click"; x: number; y: number; button: PointerButton; count: number; touch?: boolean }
      | { command: "drag"; x: number; y: number; toX: number; toY: number }
      | { command: "scroll"; x: number; y: number; deltaX: number; deltaY: number; touch?: boolean }
      | { command: "text"; text: string; x?: number; y?: number; touch?: boolean }
      | { command: "key"; keys: string; x?: number; y?: number; touch?: boolean }
    ))
  | { command: "point"; x: number; y: number }
  | { command: "waitForGap" }
  | { command: "pause" }
  | { command: "resume"; afterIdleMs?: number };

export interface ComputerScreen {
  name: string;
  isPrimary: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  monitor?: SharedMonitor | null;
}

export interface ComputerHelperStart {
  screens: ComputerScreen[];
}

export type ComputerHelperResult = ComputerHelperStart | ComputerScreenshot | null;

export const computerHelperErrors = [
  "unavailable",
  "takeover",
  "personActive",
  "screenChanged",
  "invalidInput",
  "closed",
  "failed",
] as const;
export type ComputerHelperError = (typeof computerHelperErrors)[number];

export type ComputerHelperMessage =
  | { id: number; result: ComputerHelperResult }
  | { id: number; error: ComputerHelperError; detail?: string }
  | ComputerHelperEvent;

export type ComputerHelperEvent =
  | { event: "takeover" | "closed" | "busy" }
  | { event: "returning"; remainingMs: number };

export interface ControlPermissionAnswer {
  id: string;
  allow: boolean;
  automatic?: boolean;
  bypass?: boolean;
}

export interface ComputerControlCommands {
  computerControlNoticeShown(input: { id: string }): void;
  computerControlAnswer(input: ControlPermissionAnswer & { always?: boolean }): void;
  computerControlSet(input: { action: "pause" | "resume" | "stop" | "manual" }): void;
}
