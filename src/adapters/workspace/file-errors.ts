import { textIn, type CoreKey } from "../../i18n/core";
import type { Locale } from "../../i18n";

const fileErrorKeys: ReadonlyMap<string, CoreKey> = new Map([
  ["ENOENT", "files.notFound"],
  ["EACCES", "files.permissionDenied"],
  ["EPERM", "files.permissionDenied"],
  ["ENOSPC", "files.noSpace"],
  ["EISDIR", "files.isDirectory"],
  ["EROFS", "files.readOnly"],
  ["FILE_CHANGED", "files.saveConflict"],
]);

export function fileErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return;
  if (typeof error.code === "string") return error.code;
}

export function localizeFileError(error: unknown, locale: Locale) {
  const code = fileErrorCode(error);
  const key = code && fileErrorKeys.get(code);
  return key ? Object.assign(new Error(textIn(locale, key)), { cause: error, code }) : error;
}
