import type { Permission } from "../../../../src/domain/types";
import type { CommandInput } from "../../contracts/protocol";
import { maxRemoteTextLength } from "../../contracts/remote";

export function needsThisComputer({ kind }: Permission) {
  return kind === "secret" || kind === "handover";
}

export function isValidAnswerText(value: unknown) {
  return typeof value === "string" && value.length <= maxRemoteTextLength;
}

export function isValidTextRecord(record: unknown) {
  return (
    record === undefined ||
    (!!record && typeof record === "object" && !Array.isArray(record) && Object.values(record).every(isValidAnswerText))
  );
}

const remoteAnswerFields = new Set(["allow", "text", "answers", "notes"]);

export function isValidAnswer(
  answer: Record<string, unknown> | undefined,
): answer is Record<string, unknown> & CommandInput<"answerPermission">["answer"] {
  if (!answer || typeof answer.allow !== "boolean") return false;
  if (Object.keys(answer).some((field) => !remoteAnswerFields.has(field))) return false;
  if (answer.text !== undefined && !isValidAnswerText(answer.text))
    return false;
  return isValidTextRecord(answer.answers) && isValidTextRecord(answer.notes);
}
