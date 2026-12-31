import type { MemoryNote } from "../../domain/memory";
import { memoryT } from "../../i18n/memory";

export const noteLimit = 16_000;
export const idPattern = /^[a-f0-9-]{36}$/;
const secretPattern =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{25,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)|\b(?:api[_ -]?key|token|password|secret|senha|chave)\s*[:=]\s*["']?[^\s"']{8,})/i;

const isSummaryLine = (summary: unknown): summary is string =>
  typeof summary === "string" &&
  !!summary.trim() &&
  summary.length <= 240 &&
  !/[\r\n\x00-\x1f]/.test(summary);

const isNoteBody = (body: unknown): body is string =>
  typeof body === "string" &&
  Buffer.byteLength(body) <= noteLimit &&
  !body.includes("\0");

export function validateMemoryText(summary: unknown, body: unknown) {
  if (!isSummaryLine(summary) || !isNoteBody(body))
    throw new Error(memoryT("invalid"));
  if (secretPattern.test(summary + "\n" + body))
    throw new Error(memoryT("secret"));
}
function hasNoteIdentity({ id, session }: any) {
  if (typeof id !== "string" || !idPattern.test(id)) return false;
  if (typeof session !== "string" || session.length > 200) return false;
  return !/[\r\n\x00-\x1f]/.test(session);
}

const isTimestamp = (at: unknown) =>
  typeof at === "string" && Number.isFinite(Date.parse(at));

const hasNoteTimestamps = ({ createdAt, updatedAt, lastUsedAt }: any) =>
  isTimestamp(createdAt) &&
  isTimestamp(updatedAt) &&
  (lastUsedAt === undefined || isTimestamp(lastUsedAt));

export function validateNote(value: any): asserts value is MemoryNote {
  if (!value || !hasNoteIdentity(value) || !hasNoteTimestamps(value))
    throw new Error(memoryT("invalid"));
  validateMemoryText(value.summary, value.body);
}
