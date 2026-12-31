import type { CodegraphErrorCode, Failure } from "../../domain/managed-tools";
import { rethrowAsDiskError } from "../process/disk-error";

export class CodegraphError extends Error {
  constructor(
    readonly code: CodegraphErrorCode,
    message = code as string,
  ) {
    super(message);
  }
}
export const createCodegraphError = (code: CodegraphErrorCode, detail?: string) =>
  new CodegraphError(code, detail);

export const toFailure = (error: unknown, fallback: CodegraphErrorCode): Failure => ({
  code: error instanceof CodegraphError ? error.code : fallback,
  detail:
    error instanceof Error
      ? error.message.slice(0, 300)
      : String(error).slice(0, 300),
});
export const withDiskErrorCode = <T>(operation: Promise<T>) =>
  rethrowAsDiskError(operation, (message) => new CodegraphError("disk", message));
