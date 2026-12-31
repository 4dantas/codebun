import { documentChange } from "./document-changes";
import { extensionOf, toUri } from "./file-uris";
import type { Server } from "./server";
import { type LspSession, serverConfigFor, serverWithDocument } from "./session";
import type { Requests, ServerConfig } from "./shared";

const languageIds: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescriptreact",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascriptreact",
  py: "python",
  pyi: "python",
  go: "go",
  rs: "rust",
  md: "markdown",
  yml: "yaml",
  sh: "shellscript",
  h: "c",
  cc: "cpp",
  hpp: "cpp",
  kt: "kotlin",
  cs: "csharp",
};
const incrementalSync = 2;
const noSync = 0;

interface DocumentUpdate {
  server: Server;
  textDocument: { uri: string; version: number };
  text: string;
  previous?: string;
}

function notifyChange({ server, textDocument, text, previous }: DocumentUpdate) {
  const sync = server.capabilities?.textDocumentSync;
  const mode = typeof sync === "number" ? sync : sync?.change;
  if (mode === noSync) return;
  const change = mode === incrementalSync && previous !== undefined
    ? documentChange(previous, text)
    : { text };
  server.rpc.notify("textDocument/didChange", {
    textDocument,
    contentChanges: [change],
  });
}

export function syncDocument(server: Server, path: string, text: string) {
  const version = (server.documents.get(path) ?? 0) + 1;
  const previous = server.texts.get(path);
  server.rpc.cancelQueries(path);
  server.texts.set(path, text);
  server.documents.set(path, version);
  clearTimeout(server.idle);
  const textDocument = { uri: toUri(path), version };
  if (version > 1) return notifyChange({ server, textDocument, text, previous });
  const languageId = languageIds[extensionOf(path)] ?? extensionOf(path);
  server.rpc.notify("textDocument/didOpen", {
    textDocument: { ...textDocument, languageId, text },
  });
}

interface Opening {
  server: Server;
  config: ServerConfig;
  path: string;
  document: { text: string };
}

function textReopenedByReplacement({ pool }: LspSession, crashed: Server, path: string) {
  const replacement = pool.get(crashed.config.id);
  return replacement === crashed ? undefined : replacement?.pending.get(path)?.text;
}

const isLatestOpening = ({ server, path, document }: Opening) =>
  server.pending.get(path) === document;

async function completeOpening(session: LspSession, opening: Opening) {
  const { server, config, path, document } = opening;
  await server.ready;
  if (!isLatestOpening(opening) || !session.pool.isRunning(server)) return undefined;
  session.pool.holdWorkspace();
  const read = server.diagnosticReads.get(path);
  if (read) read.ownsDocument = false;
  syncDocument(server, path, document.text);
  return server.semanticTokens
    ? { server: config.id, semanticTokens: true as const }
    : { server: config.id };
}

function concludeOpening({ pool }: LspSession, opening: Opening) {
  const { server, path } = opening;
  if (!isLatestOpening(opening)) return;
  server.pending.delete(path);
  if (pool.isRunning(server)) pool.stopWhenIdle(server);
}

export async function openDocument(
  session: LspSession,
  { path, text }: Requests["open"]["input"],
): Promise<Requests["open"]["output"]> {
  if (session.isDisposed()) return undefined;
  const config = serverConfigFor(session, path);
  if (!config) return undefined;
  const server = session.pool.get(config.id) ?? session.pool.start(config);
  const opening = { server, config, path, document: { text } };
  server.pending.set(path, opening.document);
  clearTimeout(server.idle);
  try {
    return await completeOpening(session, opening);
  } catch (error) {
    const reopenedText = textReopenedByReplacement(session, server, path);
    if (reopenedText === undefined) throw error;
    return openDocument(session, { path, text: reopenedText });
  } finally {
    concludeOpening(session, opening);
  }
}

export function changeDocument(session: LspSession, path: string, text: string) {
  const opening = session.pool
    .running()
    .find((server) => !server.documents.has(path) && server.pending.has(path))
    ?.pending.get(path);
  if (opening) opening.text = text;
  else syncDocument(serverWithDocument(session, path), path, text);
}

export function closeServerDocument({ pool }: LspSession, server: Server, path: string) {
  const wasPending = server.pending.delete(path);
  server.rpc.cancelQueries(path);
  server.texts.delete(path);
  const wasOpen = server.documents.delete(path);
  const read = server.diagnosticReads.get(path);
  server.diagnosticReads.delete(path);
  read?.end();
  if (wasOpen)
    server.rpc.notify("textDocument/didClose", {
      textDocument: { uri: toUri(path) },
    });
  if (wasPending || wasOpen) pool.stopWhenIdle(server);
}

export function closeDocument(session: LspSession, path: string) {
  for (const server of session.pool.running()) closeServerDocument(session, server, path);
  session.diagnostics.clear(path);
}
