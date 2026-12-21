import { toolFailureDetail } from "../../../../src/domain/tool-diagnostics";
import { t } from "../../../../src/i18n/core";
import { machineDirectory } from "../execution/preferences";
import { savedSshDestination } from "./profiles";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import { dispatchSshOperation } from "./ssh-operation";
import { MachineFailure } from "./channel";
import type { MachineRequest } from "./requests";

export async function dispatchDirectoryTask(
  target: string,
  request: Extract<MachineRequest, { action: "workInDirectory" }>,
  signal: AbortSignal,
) {
  const address = savedSshDestination(machineDirectory(target));
  if (!address) throw new Error(t("execution.targetChanged"));
  const reply = await dispatchSshOperation(address, request, signal).catch(
    (failure) => {
      if (failure instanceof MachineFailure)
        throw new Error(t("execution.sshOffline"));
      throw failure;
    },
  );
  return directoryResult(reply);
}

export function directoryResult(reply: unknown) {
  if (reply && typeof reply === "object") {
    if ("problem" in reply && reply.problem === "directory")
      throw new Error(t("execution.sshDirectory"));
    if ("problem" in reply && reply.problem === "agent")
      throw new Error(t("execution.sshAgent"));
    if ("problem" in reply) {
      if (reply.problem === "timeout")
        throw new OutcomeUnknownError(t("execution.sshTimeout"));
      if (reply.problem === "output")
        throw new OutcomeUnknownError(t("execution.sshOutput"));
      if (reply.problem === "command") {
        const exit =
          "exitCode" in reply && Number.isInteger(reply.exitCode)
            ? " (" + reply.exitCode + ")"
            : "";
        const detail =
          "detail" in reply && typeof reply.detail === "string"
            ? toolFailureDetail(reply.detail)
            : undefined;
        throw new Error(
          [t("execution.sshCommand") + exit, detail].filter(Boolean).join("\n"),
        );
      }
    }
    if (
      "text" in reply &&
      typeof reply.text === "string" &&
      !("patch" in reply)
    )
      return { status: "completed" as const, text: reply.text };
  }
  throw new OutcomeUnknownError(t("execution.invalidReply"));
}
