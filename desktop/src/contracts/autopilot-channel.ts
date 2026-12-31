import type { ComputerScreenshot } from "../../../src/domain/computer-control/types";
import type { ComputerHelperError, ComputerHelperRequest, ComputerHelperStart } from "./computer-control";

export const channelFrameKinds = { control: 0, open: 1, opened: 2, data: 3, end: 4, credit: 5 } as const;
export type ChannelFrameKind = (typeof channelFrameKinds)[keyof typeof channelFrameKinds];

export const CHANNEL_HEADER_BYTES = 9;
export const CHANNEL_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
export const CHANNEL_STREAM_WINDOW_BYTES = 256 * 1024;

export type GuestStreamTarget = { target: "tcp"; host: string; port: number };
export type HostStreamTarget = { target: "import" } | { target: "export"; path: string };

export type GuestRequest =
  | ComputerHelperRequest
  | { command: "watch"; isEnabled: boolean; framesPerSecond: number }
  | { command: "open"; url: string }
  | { command: "page" }
  | { command: "run"; script: string; isBackground: boolean; timeoutMs: number }
  | { command: "inspectField"; origin: string; selector: string }
  | { command: "fillSecret"; origin: string; selector: string; secret: string; submits: boolean }
  | { command: "shutdown" };

export interface GuestPage {
  origin?: string;
  url?: string;
  visibleOrigins: string[];
  embeddedOrigins: string[];
}

export interface GuestCommandReport {
  exitCode?: number;
  stdout: string;
  stderr: string;
  hasTimedOut: boolean;
  isTruncated: boolean;
}

export type GuestResult = ComputerHelperStart | ComputerScreenshot | GuestPage | GuestCommandReport | null;

export type GuestMessage =
  | { id: number; result: GuestResult }
  | { id: number; error: ComputerHelperError; detail?: string }
  | { event: "ready"; version: number }
  | ({ event: "frame" } & ComputerScreenshot);
