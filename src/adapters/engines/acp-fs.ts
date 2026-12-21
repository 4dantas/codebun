import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
import type { TextFormat } from "../../domain/workspace-files";
import type { EventSink, SessionOptions } from "../../domain/types";
import { decodeFileText } from "../workspace/text-format";
import { saveFile } from "../workspace/files";
import { NativeRpcError } from "./rpc";

export const maxTextBytes = 32 * 1024 * 1024;

const binarySniffBytes = 8000;

const invalidParamsError = (message: string) =>
  new NativeRpcError(message, -32602);
const fileNotFoundError = (message: string) =>
  new NativeRpcError(message, -32002);
const refusedError = (message: string) => new NativeRpcError(message, -32603);

export function uiStateDirectory(env = process.env) {
  const variable = (name: string) => env[name] || undefined;
  return (
    variable("CODEBUN_UI_STATE_DIR") ??
    join(
      variable("XDG_STATE_HOME") ??
        (variable("HOME") ? join(env.HOME!, ".local/state") : tmpdir()),
      "codebun/ui",
    )
  );
}

export function fnv1a64(bytes: Uint8Array) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes)
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash.toString(16).padStart(16, "0");
}

export function stateFileName(key: string) {
  const bytes = new TextEncoder().encode(key);
  let name = "";
  for (const byte of bytes)
    name +=
      /[A-Za-z0-9.-]/.test(String.fromCharCode(byte)) && byte < 128
        ? String.fromCharCode(byte)
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  if (name.length > 238) name = `${name.slice(0, 238 - 18)}~${fnv1a64(bytes)}`;
  return `${name}.json`;
}

interface Draft {
  schema: number;
  path: string;
  text: string;
  base: { text: string; mtimeMs: number; format?: TextFormat | null };
}

export async function unsavedText(
  path: string,
  mtimeMs: number,
  dir = uiStateDirectory(),
) {
  const draftJson = await readFile(
    join(dir, stateFileName(`codebun.files.draft.v1:${path}`)),
    "utf8",
  ).catch(() => undefined);
  if (!draftJson) return;
  try {
    const draft = JSON.parse(draftJson) as Draft;
    if (
      draft.schema === 1 &&
      draft.path === path &&
      draft.base?.mtimeMs === mtimeMs &&
      typeof draft.text === "string"
    ) {
      return draft.base.format == null && draft.base.text?.startsWith("\uFEFF")
        ? draft.text.replace("\uFEFF", "")
        : draft.text;
    }
  } catch {}
}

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

async function resolveWithinRoots(path: unknown, roots: string[]) {
  if (typeof path !== "string" || !isAbsolute(path))
    throw invalidParamsError(t("acp.fs.absolutePath"));
  const target = resolve(path);
  let existing = target;
  let missingSuffix = "";
  for (;;) {
    const real = await realpath(existing).catch(() => undefined);
    if (real) {
      const location = missingSuffix ? join(real, missingSuffix) : real;
      const reals = await Promise.all(
        roots.map((root) => realpath(root).catch(() => undefined)),
      );
      if (
        reals.some(
          (root) =>
            root &&
            (location === root ||
              location.startsWith(root.endsWith(sep) ? root : root + sep)),
        )
      )
        return target;
      break;
    }
    const parent = dirname(existing);
    if (parent === existing) break;
    missingSuffix = missingSuffix
      ? join(basename(existing), missingSuffix)
      : basename(existing);
    existing = parent;
  }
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
      if (typeof params?.content !== "string")
        throw invalidParamsError(t("acp.fs.content"));
      const isWriteForbidden = options.readOnly || options.mode === "plan";
      if (isWriteForbidden) throw refusedError(t("acp.fs.readOnly"));
      if (Buffer.byteLength(params.content) > maxTextBytes)
        throw refusedError(t("acp.fs.tooLarge", { path, limit: maxTextBytes }));
      const displayedPath = relative(options.cwd, path) || path;
      if (agentControlFilePattern.test(path.split(sep).join("/"))) {
        const answer = await sink.ask({
          id: `acp:fs:${randomUUID()}`,
          title: t("acp.fs.askTitle", { path: displayedPath }),
          detail: t("acp.fs.askDetail", { path }),
          operation: { file: path, directory: options.cwd },
        });
        if (!answer.allow) throw refusedError(t("acp.fs.declined", { path }));
      }
      const disk = await readTextFile(path);
      const after = keepLineEndings(disk?.text, params.content);
      if (disk) await saveFile(path, after, disk.mtimeMs, disk.format);
      else {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, after, { flag: "wx" });
      }
      sink.emit({
        type: "fileWrite",
        sessionId,
        path,
        before: disk?.text ?? null,
        after,
      });
      return {};
    },
  };
}
