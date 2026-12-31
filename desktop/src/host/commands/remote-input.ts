import { type CoreKey } from "../../../../src/i18n/core";
import { isEngine } from "../../../../src/domain/types";
import type { CommandInput } from "../../contracts/protocol";
import { type RemoteDispatchContext } from "./remote-dispatch";

export const maxRemoteIdLength = 200;

export const maxRemoteEffortLength = 64;

export type RejectRemoteCall = (key: CoreKey) => never;

export type RemoteInput = Record<string, unknown> | undefined;

export function validateRemoteSettings(
  context: RemoteDispatchContext,
  input: RemoteInput,
  reject: RejectRemoteCall,
): CommandInput<"configure"> {
  if (context.isWelcomeScreen)
    return reject("remoteHost.configure");
  return {
    ...remoteAgentSettings(input, reject),
    ...remoteModelSettings(input, reject),
  };
}

export function remoteAgentSettings(input: RemoteInput, reject: RejectRemoteCall) {
  const settings: CommandInput<"configure"> = {};
  if (input?.engine !== undefined) {
    if (typeof input.engine !== "string" || !isEngine(input.engine))
      return reject("remoteHost.agent");
    settings.engine = input.engine;
  }
  if (input?.mode !== undefined) {
    if (input.mode !== "goal" && input.mode !== "plan" && input.mode !== "auto")
      return reject("remoteHost.mode");
    settings.mode = input.mode;
  }
  return settings;
}

export function isShortText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength;
}

export function remoteModelSettings(input: RemoteInput, reject: RejectRemoteCall) {
  const settings: CommandInput<"configure"> = {};
  if (input?.model !== undefined) {
    if (!isShortText(input.model, maxRemoteIdLength))
      return reject("remoteHost.model");
    settings.model = input.model;
  }
  if (input?.effort !== undefined) {
    if (!isShortText(input.effort, maxRemoteEffortLength))
      return reject("remoteHost.effort");
    settings.effort = input.effort;
  }
  if (input?.ultracode !== undefined) {
    if (typeof input.ultracode !== "boolean")
      return reject("remoteHost.option");
    settings.ultracode = input.ultracode;
  }
  return settings;
}
