import type { ComputerAction, ComputerInput, GuidePoint, PointerPreview } from "../../../../src/domain/computer-control/types";
import type { ComputerHelperRequest, ComputerScreen, UnchangedScreenPart } from "../../contracts/computer-control";
import { ComputerHelperFailure } from "./helper-process";


const MAX_TAPS = 2;

export function pointOf(input: ComputerInput | GuidePoint) {
  return input.x === undefined || input.y === undefined ? undefined : { x: input.x, y: input.y };
}

export function pointerPreview(input: ComputerInput | GuidePoint, screen?: ComputerScreen): PointerPreview | undefined {
  const point = pointOf(input);
  if (!screen?.monitor || !point) return;
  const { width, height, monitor } = screen;
  const relative = (x: number, y: number) =>
    x >= 0 && x < width && y >= 0 && y < height ? { x: x / width, y: y / height } : undefined;
  const origin = relative(point.x, point.y);
  if (!origin) return;
  const destination = input.type === "drag" ? relative(input.toX, input.toY) : undefined;
  return { monitor, ...origin, destination };
}

export function isTouchGesture(input: ComputerInput) {
  if (input.type === "scroll") return !input.usesMouse;
  return input.type === "click" && !input.usesMouse && input.button === "left" && input.count <= MAX_TAPS;
}

export function isTyping(action: ComputerAction): action is Extract<ComputerInput, { type: "text" | "key" }> {
  return action.type === "text" || action.type === "key";
}

export function withoutField(input: ComputerInput): ComputerInput {
  return isTyping(input) ? { ...input, x: undefined, y: undefined, target: undefined } : input;
}

export function hasFailedAs(failure: unknown, code: ComputerHelperFailure["code"]) {
  return failure instanceof ComputerHelperFailure && failure.code === code;
}

export function requestInput(
  input: ComputerInput,
  mustStayUnchanged: UnchangedScreenPart,
  sharesDesktop: boolean,
): ComputerHelperRequest {
  const touch = sharesDesktop && (isTouchGesture(input) || (isTyping(input) && !input.usesMouse)) ? { touch: true } : {};
  switch (input.type) {
    case "click":
      return { command: "click", mustStayUnchanged, x: input.x, y: input.y, button: input.button, count: input.count, ...touch };
    case "drag":
      return { command: "drag", mustStayUnchanged, x: input.x, y: input.y, toX: input.toX, toY: input.toY };
    case "scroll":
      return { command: "scroll", mustStayUnchanged, x: input.x, y: input.y, deltaX: input.deltaX, deltaY: input.deltaY, ...touch };
    case "text":
      return { command: "text", mustStayUnchanged, text: input.text, ...pointOf(input), ...touch };
    case "key":
      return { command: "key", mustStayUnchanged, keys: input.keys, ...pointOf(input), ...touch };
  }
}
