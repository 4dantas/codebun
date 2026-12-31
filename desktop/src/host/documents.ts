/// <reference path="./pdf-worker.d.ts" />
import { constants } from "node:fs";
import { open, rm, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { encodeFileText } from "../../../src/adapters/workspace/text-format";
import type { TextFormat } from "../../../src/domain/workspace-files";
import type { Attachment } from "../../../src/domain/types";
import { coreLocale } from "../../../src/i18n/core";
import { documentT } from "../contracts/document-i18n";
import { extractPdfText, maxDocumentText } from "../contracts/pdf-text";

export const maxDocumentBytes = 20 * 1024 * 1024;
const markdown = /\.(md|mdx|markdown)$/i;
export const isTextDocument = (path: string) =>
  markdown.test(path) || /\.pdf$/i.test(path);

export async function documentBytes(path: string, limit = maxDocumentBytes) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const fileStats = await file.stat();
    if (!fileStats.isFile())
      throw new Error(documentT(coreLocale())("documents.read.invalid"));
    if (fileStats.size > limit)
      throw new Error(documentT(coreLocale())("documents.read.large"));
    const bytes = Buffer.alloc(Math.min(fileStats.size + 1, limit + 1));
    let length = 0;
    while (length < bytes.length) {
      const readResult = await file.read(
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (!readResult.bytesRead) break;
      length += readResult.bytesRead;
    }
    const final = await file.stat();
    if (length > limit || final.size > limit)
      throw new Error(documentT(coreLocale())("documents.read.large"));
    if (final.size !== length || final.mtimeMs !== fileStats.mtimeMs)
      throw new Error(documentT(coreLocale())("documents.read.changed"));
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

let pdfModule:
  Promise<typeof import("pdfjs-dist/legacy/build/pdf.mjs")> | undefined;
async function pdfLibrary() {
  pdfModule ??= (async () => {
    if (!globalThis.DOMMatrix) {
      const { default: Matrix } = await import("@thednp/dommatrix");
      globalThis.DOMMatrix = Matrix as unknown as typeof DOMMatrix;
    }
    const worker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
    (globalThis as typeof globalThis & { pdfjsWorker?: unknown }).pdfjsWorker =
      worker;
    return import("pdfjs-dist/legacy/build/pdf.mjs");
  })();
  return pdfModule;
}

export interface DocumentText {
  text: string;
  pages?: number;
  truncated: boolean;
}
export interface DocumentReaderOptions {
  resourceDirectory?: string;
}

async function pdfResources() {
  for (const path of [
    join(import.meta.dir, "pdf-data"),
    resolve(import.meta.dir, "../../node_modules/pdfjs-dist"),
  ]) {
    if (
      await stat(join(path, "cmaps")).then(
        (cmapsDirectory) => cmapsDirectory.isDirectory(),
        () => false,
      )
    )
      return path;
  }
  throw new Error(documentT(coreLocale())("documents.read.invalid"));
}

export async function readDocumentText(
  path: string,
  options: DocumentReaderOptions = {},
): Promise<DocumentText> {
  const translate = documentT(coreLocale());
  if (!isTextDocument(path))
    throw new Error(translate("documents.read.invalid"));
  const bytes = await documentBytes(path);
  if (markdown.test(path)) return readMarkdownText(bytes, translate);
  return readPdfText(bytes, options, translate);
}

type Translate = ReturnType<typeof documentT>;

function readMarkdownText(bytes: Awaited<ReturnType<typeof documentBytes>>, translate: Translate): DocumentText {
  if (bytes.includes(0)) throw new Error(translate("documents.read.invalid"));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(translate("documents.read.invalid"));
  }
  return {
    text: text.slice(0, maxDocumentText),
    truncated: text.length > maxDocumentText,
  };
}

async function pdfResource(
  { kind, filename }: { kind: string; filename: string },
  options: DocumentReaderOptions,
  translate: Translate,
) {
  const directory =
    kind === "cMapUrl"
      ? "cmaps"
      : kind === "standardFontDataUrl"
        ? "standard_fonts"
        : undefined;
  if (!directory || !/^[\w-]+\.(bcmap|pfb|ttf)$/.test(filename))
    throw new Error(translate("documents.read.invalid"));
  const root = options.resourceDirectory ?? (await pdfResources());
  return new Uint8Array(
    await documentBytes(join(root, directory, filename), 2 * 1024 * 1024),
  );
}

function pdfFailure(error: unknown, translate: Translate) {
  const name = (error as { name?: string })?.name;
  if (name === "PasswordException")
    return new Error(translate("documents.pdf.password"));
  if (name === "InvalidPDFException")
    return new Error(translate("documents.pdf.invalid"));
  return error;
}

async function readPdfText(
  bytes: Awaited<ReturnType<typeof documentBytes>>,
  options: DocumentReaderOptions,
  translate: Translate,
): Promise<DocumentText> {
  const { getDocument } = await pdfLibrary();
  let resourceFailed = false;
  class DocumentDataFactory {
    async fetch(request: { kind: string; filename: string }) {
      try {
        return await pdfResource(request, options, translate);
      } catch (error) {
        resourceFailed = true;
        throw error;
      }
    }
  }
  const task = getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    disableFontFace: true,
    useWasm: false,
    useWorkerFetch: false,
    enableXfa: false,
    BinaryDataFactory: DocumentDataFactory,
    stopAtErrors: true,
  });
  try {
    const pdf = await task.promise;
    const readResult = await extractPdfText(pdf);
    if (resourceFailed) throw new Error(translate("documents.read.invalid"));
    if (!readResult.text.trim())
      throw new Error(translate("documents.pdf.empty"));
    return readResult;
  } catch (error) {
    if (resourceFailed) throw new Error(translate("documents.read.invalid"));
    throw pdfFailure(error, translate);
  } finally {
    await task.destroy();
  }
}

export async function documentAttachment(path: string): Promise<Attachment> {
  const readResult = await readDocumentText(path);
  if (readResult.truncated)
    throw new Error(documentT(coreLocale())("documents.pdf.textLimit"));
  const name = basename(path);
  return {
    id: crypto.randomUUID(),
    kind: "text",
    name,
    text: documentT(coreLocale())("documents.read.header", {
      name: JSON.stringify(name),
      path: JSON.stringify(path),
      text: readResult.text,
    }),
  };
}

function isSavablePath(destination: string) {
  return typeof destination === "string" && isAbsolute(destination) && !destination.includes("\0");
}

function isSavableText(text: string) {
  return typeof text === "string" && Buffer.byteLength(text, "utf8") <= maxDocumentBytes;
}

export async function saveDocumentCopy(destination: string, text: string, { source, format }: { source?: string; format?: TextFormat } = {}) {
  if (!isSavablePath(destination) || !isSavableText(text))
    throw new Error(documentT(coreLocale())("documents.draft.storage"));
  const bytes = encodeFileText(text, format ?? { encoding: "utf8", bom: false });
  const mode = source === undefined ? 0o600 : await stat(source).then(
    (details) => details.mode & 0o777,
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  const file = await open(destination, "wx", mode);
  try {
    try {
      await file.writeFile(bytes);
      if (mode !== undefined) await file.chmod(mode);
      await file.sync();
      return { path: destination, mtimeMs: (await file.stat()).mtimeMs };
    } finally {
      await file.close();
    }
  } catch (error) {
    await rm(destination, { force: true });
    throw error;
  }
}
