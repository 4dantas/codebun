import { stripVTControlCharacters } from "node:util";

const MAX_TOOL_FAILURE_DETAIL_LENGTH = 2000;
const TRUNCATED_DETAIL_SEPARATOR = "\n…\n";
const privateKey = /-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n]*PRIVATE KEY-----|$)/gi;
const credentialField = /(?:password|passwd|secret|token|api[-_ ]?key|authorization|cookie|credential)[\w-]{0,64}["']?\s*[:=]/i;
const credentialValue = /\b(?:Bearer\s+\S+|(?:gh[pousr]_|github_pat_|sk[-_](?:proj-)?|xox[baprs]-)[\w-]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)\b/i;
const urlCredentials = /:\/\/[^\s/@]+@/;

function readDiagnosticText(detail: string): string {
  if (!/^\s*["[{]/.test(detail)) return detail;
  try {
    return readPayloadText(JSON.parse(detail), detail);
  } catch {
    return detail;
  }
}

function readPayloadText(payload: unknown, detail: string): string {
  if (typeof payload === "string") return payload;
  if (!Array.isArray(payload)) return readStructuredError(payload);
  return payload.every((entry) => typeof entry === "number") ? detail : readContentBlocks(payload);
}

function readContentBlocks(blocks: any[]): string {
  return blocks.map((block) => {
    const content = block?.type === "content" ? block.content : block;
    return content?.type === "text" && typeof content.text === "string" ? content.text : "";
  }).filter(Boolean).join("\n");
}

function readStructuredError(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const { stderr, message, error } = payload as { stderr?: unknown; message?: unknown; error?: unknown };
  return [stderr, message].find((text) => typeof text === "string") ?? readErrorField(error);
}

function readErrorField(error: unknown): string {
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" ? message : "";
}

export function toolFailureDetail(detail: string | undefined): string | undefined {
  if (typeof detail !== "string") return;
  const diagnostic = stripVTControlCharacters(readDiagnosticText(detail))
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(privateKey, "[redacted]")
    .split("\n")
    .map((line) => credentialField.test(line) || credentialValue.test(line) || urlCredentials.test(line) ? "[redacted]" : line)
    .join("\n")
    .trim();
  if (diagnostic.length <= MAX_TOOL_FAILURE_DETAIL_LENGTH) return diagnostic || undefined;
  const halfLength = Math.floor((MAX_TOOL_FAILURE_DETAIL_LENGTH - TRUNCATED_DETAIL_SEPARATOR.length) / 2);
  return diagnostic.slice(0, halfLength) + TRUNCATED_DETAIL_SEPARATOR + diagnostic.slice(-halfLength);
}
