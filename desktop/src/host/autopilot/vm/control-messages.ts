import { computerHelperErrors } from "../../../contracts/computer-control";
import type { GuestMessage, GuestRequest, GuestResult } from "../../../contracts/autopilot-channel";
import { ChannelProtocolError } from "./frames";

const CHANNEL_VERSION = 1;
const BASE64_IMAGE = /^[A-Za-z0-9+/]+={0,2}$/;

function isRecord(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

function isPositiveInteger(input: unknown): input is number {
  return Number.isSafeInteger(input) && Number(input) > 0;
}

function isOptionalString(input: unknown) {
  return input === undefined || typeof input === "string";
}

function hasPositiveSize(record: Record<string, unknown>) {
  return isPositiveInteger(record.width) && isPositiveInteger(record.height);
}

function isBase64Jpeg(jpeg: unknown) {
  return typeof jpeg === "string" && jpeg.length % 4 === 0 && BASE64_IMAGE.test(jpeg);
}

function isScreenshot(input: unknown) {
  return isRecord(input) && hasPositiveSize(input) && isBase64Jpeg(input.jpeg);
}

function isScreen(input: unknown) {
  if (!isRecord(input) || typeof input.name !== "string" || typeof input.isPrimary !== "boolean") return false;
  return Number.isSafeInteger(input.x) && Number.isSafeInteger(input.y) && hasPositiveSize(input);
}

function isCommandReport(input: unknown) {
  if (!isRecord(input) || !(input.exitCode === undefined || Number.isSafeInteger(input.exitCode))) return false;
  const hasOutput = typeof input.stdout === "string" && typeof input.stderr === "string";
  return hasOutput && typeof input.hasTimedOut === "boolean" && typeof input.isTruncated === "boolean";
}

function isTextList(input: unknown) {
  return Array.isArray(input) && input.every((text) => typeof text === "string");
}

function isPage(input: unknown) {
  if (!isRecord(input) || !isOptionalString(input.origin) || !isOptionalString(input.url)) return false;
  return isTextList(input.visibleOrigins) && isTextList(input.embeddedOrigins);
}

function isUnsolicitedEvent(message: Record<string, unknown>) {
  if ("id" in message) return false;
  if (message.event === "ready") return message.version === CHANNEL_VERSION;
  return message.event === "frame" && isScreenshot(message);
}

function isHelperError(message: Record<string, unknown>) {
  if ("result" in message || !isOptionalString(message.detail)) return false;
  return computerHelperErrors.some((code) => code === message.error);
}

function isReply(message: Record<string, unknown>) {
  if ("event" in message || !isPositiveInteger(message.id)) return false;
  if ("result" in message && !("error" in message)) return true;
  return isHelperError(message);
}

export function readGuestMessage(text: string): GuestMessage {
  const message: unknown = JSON.parse(text);
  if (!isRecord(message)) throw new ChannelProtocolError("Invalid Autopiloto control message");
  if (isUnsolicitedEvent(message) || isReply(message)) return message as GuestMessage;
  throw new ChannelProtocolError("Invalid Autopiloto control message");
}

function isExpectedResult(command: GuestRequest["command"], response: GuestResult) {
  switch (command) {
    case "start":
      return isRecord(response) && Array.isArray(response.screens) && response.screens.every(isScreen);
    case "screenshot":
      return isScreenshot(response);
    case "open":
    case "page":
      return isPage(response);
    case "run":
      return isCommandReport(response);
    default:
      return response === null;
  }
}

export function checkGuestResult(command: GuestRequest["command"], response: GuestResult) {
  if (!isExpectedResult(command, response))
    throw new ChannelProtocolError(`Invalid Autopiloto reply for ${command}`);
}
