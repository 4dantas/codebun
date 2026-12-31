import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { t } from "../../i18n/core";
import type { EventSink, SessionOptions } from "../../domain/types";
import { decodeFileText } from "../workspace/text-format";
import { saveFile } from "../workspace/files";
import { NativeRpcError } from "./rpc";
import { unsavedText } from "./acp-drafts";

export { fnv1a64, stateFileName, uiStateDirectory, unsavedText } from "./acp-drafts";

export const maxTextBytes = 32 * 1024 * 1024;

const binarySniffBytes = 8000;

const invalidParamsError = (message: string) =>
  new NativeRpcError(message, -32602);
const fileNotFoundError = (message: string) =>
  new NativeRpcError(message, -32002);
const refusedError = (message: string) => new NativeRpcError(message, -32603);

export function sliceLines(
  text: string,
  line?: number | null,
  limit?: number | null,
) {
  if (line == null && limit == null) return text;
  const lines = text.split(/(?<=\n)/);
  const start = (line ?? 1) - 1;
  return lines.slice(start, limit == null ? undefined : start + limit).join("");
}

const isOptionalIntegerAtLeast = (value: unknown, least: number) =>
  value == null || (Number.isInteger(value) && (value as number) >= least);

async function locateThroughSymlinks(target: string) {
  let existing = target;
  let missingSuffix = "";
  for (;;) {
    const real = await realpath(existing).catch(() => undefined);
    if (real) return missingSuffix ? join(real, missingSuffix) : real;
    const parent = dirname(existing);
    if (parent === existing) return;
    missingSuffix = missingSuffix
      ? join(basename(existing), missingSuffix)
      : basename(existing);
    existing = parent;
  }
}

const isAtOrUnder = (location: string, root: string) =>
  location === root ||
  location.startsWith(root.endsWith(sep) ? root : root + sep);

async function isInsideAnyRoot(location: string, roots: string[]) {
  const reals = await Promise.all(
    roots.map((root) => realpath(root).catch(() => undefined)),
  );
  return reals.some((root) => root && isAtOrUnder(location, root));
}

async function resolveWithinRoots(path: unknown, roots: string[]) {
  if (typeof path !== "string" || !isAbsolute(path))
    throw invalidParamsError(t("acp.fs.absolutePath"));
  const target = resolve(path);
  const location = await locateThroughSymlinks(target);
  if (location && (await isInsideAnyRoot(location, roots))) return target;
  throw refusedError(t("acp.fs.outside", { path: target }));
}

async function readTextFile(path: string) {
  const fileStat = await stat(path).catch(() => undefined);
  if (!fileStat) return;
  if (!fileStat.isFile()) throw refusedError(t("acp.fs.notFile", { path }));
  if (fileStat.size > maxTextBytes)
    throw refusedError(t("acp.fs.tooLarge", { path, limit: maxTextBytes }));
  const bytes = await readFile(path);
  if (bytes.subarray(0, binarySniffBytes).includes(0))
    throw refusedError(t("acp.fs.binary", { path }));
  return { ...decodeFileText(bytes), mtimeMs: fileStat.mtimeMs };
}

const agentControlFilePattern =
  /(^|\/)(\.git|\.codebun|\.claude|\.codex|\.gemini|\.cursor|\.vscode|\.zed|\.idea)(\/|$)|(^|\/)\.mcp\.json$/;

function keepLineEndings(previous: string | undefined, next: string) {
  return previous?.includes("\r\n") && !next.includes("\r\n")
    ? next.replaceAll("\n", "\r\n")
    : next;
}

function assertWritableContent(
  path: string,
  content: unknown,
  options: SessionOptions,
): asserts content is string {
  if (typeof content !== "string")
    throw invalidParamsError(t("acp.fs.content"));
  const isWriteForbidden = options.readOnly || options.mode === "plan";
  if (isWriteForbidden) throw refusedError(t("acp.fs.readOnly"));
  if (Buffer.byteLength(content) > maxTextBytes)
    throw refusedError(t("acp.fs.tooLarge", { path, limit: maxTextBytes }));
}

async function confirmAgentControlFileWrite(
  path: string,
  options: SessionOptions,
  sink: EventSink,
) {
  if (!agentControlFilePattern.test(path.split(sep).join("/"))) return;
  const displayedPath = relative(options.cwd, path) || path;
  const answer = await sink.ask({
    id: `acp:fs:${randomUUID()}`,
    title: t("acp.fs.askTitle", { path: displayedPath }),
    detail: t("acp.fs.askDetail", { path }),
    operation: { file: path, directory: options.cwd },
  });
  if (!answer.allow) throw refusedError(t("acp.fs.declined", { path }));
}

async function writeKeepingFormat(path: string, content: string) {
  const disk = await readTextFile(path);
  const after = keepLineEndings(disk?.text, content);
  if (disk) await saveFile(path, after, disk.mtimeMs, disk.format);
  else {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, after, { flag: "wx" });
  }
  return { before: disk?.text ?? null, after };
}

export function acpFiles(
  options: SessionOptions,
  sink: EventSink,
  drafts?: string,
) {
  return {
    async read(params: any) {
      const path = await resolveWithinRoots(params?.path, options.roots);
      if (
        !isOptionalIntegerAtLeast(params?.line, 1) ||
        !isOptionalIntegerAtLeast(params?.limit, 0)
      )
        throw invalidParamsError(t("acp.fs.lines"));
      const disk = await readTextFile(path);
      if (!disk) throw fileNotFoundError(t("acp.fs.missing", { path }));
      const text = (await unsavedText(path, disk.mtimeMs, drafts)) ?? disk.text;
      return { content: sliceLines(text, params.line, params.limit) };
    },

    async write(params: any, sessionId: string) {
      const path = await resolveWithinRoots(params?.path, options.roots);
      const content: unknown = params?.content;
      assertWritableContent(path, content, options);
      await confirmAgentControlFileWrite(path, options, sink);
      const written = await writeKeepingFormat(path, content);
      sink.emit({ type: "fileWrite", sessionId, path, ...written });
      return {};
    },
  };
}
