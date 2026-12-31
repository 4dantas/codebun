import type { EngineId, Permission } from "../types";

export const computerControlFeatureId = "computer-control";

export const computerControlModes = ["ask", "auto"] as const;
export type ComputerControlMode = (typeof computerControlModes)[number];

export type PointerButton = "left" | "right" | "middle";

interface IntendedAction {
  purpose: string;
  context?: string;
  critical: boolean;
}

interface ScreenPoint {
  target: string;
  x: number;
  y: number;
}

type PointedAction = IntendedAction & ScreenPoint;

interface MouseChoice {
  usesMouse?: boolean;
}

type FocusedTyping = IntendedAction & MouseChoice & Partial<ScreenPoint>;

export type GuidePoint = ScreenPoint & { type: "point"; purpose: string };

export type ComputerInput =
  | (PointedAction & MouseChoice & { type: "click"; button: PointerButton; count: number })
  | (PointedAction & { type: "drag"; toX: number; toY: number })
  | (PointedAction & MouseChoice & { type: "scroll"; deltaX: number; deltaY: number })
  | (FocusedTyping & { type: "text"; text: string })
  | (FocusedTyping & { type: "key"; keys: string });

export type ForeseenInput =
  | { type: "click" | "drag" | "scroll"; target: string }
  | { type: "text"; text: string; target?: string }
  | { type: "key"; keys: string; target?: string };

export type IntendedInput = ForeseenInput & Pick<IntendedAction, "purpose" | "critical">;

export const MAX_FORESEEN_INPUTS = 8;

export type ComputerAction =
  | (ComputerInput & { next?: ForeseenInput[] })
  | GuidePoint
  | { type: "screenshot"; purpose: string; screen?: number }
  | { type: "wait"; seconds: number }
  | { type: "release" };

export interface ComputerScreenshot {
  jpeg: string;
  width: number;
  height: number;
}

export interface ScreenSummary {
  screen: number;
  name: string;
  isPrimary: boolean;
  x: number;
  y: number;
}

export interface SharedMonitor {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

export interface PointerPreview {
  monitor: SharedMonitor;
  x: number;
  y: number;
  destination?: { x: number; y: number };
}

export type AutomaticPermissionMode = "on" | "bypass";

export interface ComputerControlState {
  phase: "starting" | "active" | "paused" | "asking";
  agent: string;
  avatarSeed?: string;
  engine: EngineId;
  purpose: string;
  noticeId?: string;
  activity?: ComputerInput["type"] | "activation" | "point" | "screenshot" | "wait";
  activityDetail?: string;
  screen?: number;
  isHeld?: boolean;
  sharesDesktop?: boolean;
  isWaitingForPerson?: boolean;
  continuesAt?: number;
  preview?: PointerPreview;
  automaticPermissions?: AutomaticPermissionMode | "evaluating";
  permission?: Permission;
}
