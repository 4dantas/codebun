import { resolve } from "node:path";
import { DiagnosticRead } from "./diagnostic-read";
import { closeServerDocument, syncDocument } from "./documents";
import type { Server } from "./server";
import { findServerWithDocument, type LspSession, serverConfigFor } from "./session";
import type { Diagnosis, Diagnostic, Requests } from "./shared";

const defaultDiagnosticTimeoutMs = 4000;

interface Inspection {
  server: Server;
  path: string;
  timeoutMs: number;
  diskText?: string;
}

const isEditorDocument = (server: Server, path: string) =>
  server.pending.has(path) ||
  (server.documents.has(path) && !server.diagnosticReads.get(path)?.ownsDocument);

function releaseRead(session: LspSession, { server, path }: Inspection, read: DiagnosticRead) {
  read.readers--;
  if (read.readers || server.diagnosticReads.get(path) !== read) return;
  server.diagnosticReads.delete(path);
  if (read.ownsDocument && !server.pending.has(path)) {
    closeServerDocument(session, server, path);
    session.diagnostics.clear(path, server);
  }
  read.end();
}

async function inspectDocument(session: LspSession, inspection: Inspection): Promise<Diagnostic[]> {
  const { server, path, timeoutMs, diskText } = inspection;
  const existingRead = server.diagnosticReads.get(path);
  const hasNothingToRead = !existingRead && diskText === undefined;
  if (isEditorDocument(server, path) || hasNothingToRead)
    return session.diagnostics.of(path);

  const read = existingRead ?? new DiagnosticRead();
  read.readers++;
  try {
    if (!existingRead && diskText !== undefined) {
      server.diagnosticReads.set(path, read);
      session.pool.holdWorkspace();
      syncDocument(server, path, diskText);
    }
    return await read.waitForPublication(timeoutMs);
  } finally {
    releaseRead(session, inspection, read);
  }
}

async function diagnoseUnopenedFile(session: LspSession, path: string, timeoutMs: number) {
  const { context, pool } = session;
  const text = await context.readFile(path);
  if (text === undefined || session.isDisposed()) return undefined;
  const config = serverConfigFor(session, path);
  if (!config) return null;
  const server = findServerWithDocument(session, path) ?? pool.get(config.id) ?? pool.start(config);
  await server.ready;
  if (!pool.isRunning(server)) return undefined;
  return inspectDocument(session, { server, path, timeoutMs, diskText: text });
}

async function diagnosePath(session: LspSession, path: string, timeoutMs: number) {
  if (session.isDisposed()) return undefined;
  const openServer = findServerWithDocument(session, path);
  if (openServer) return inspectDocument(session, { server: openServer, path, timeoutMs });
  if (!serverConfigFor(session, path)) return null;
  return diagnoseUnopenedFile(session, path, timeoutMs);
}

const isValidTimeout = (timeoutMs: unknown): timeoutMs is number =>
  typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0;

function publishedDiagnosis({ diagnostics }: LspSession): Diagnosis {
  const published = diagnostics.all();
  return { diagnostics: published, checkedPaths: Object.keys(published), unsupportedPaths: [] };
}

export async function diagnose(
  session: LspSession,
  { paths, timeoutMs }: Requests["diagnose"]["input"] = {},
): Promise<Diagnosis> {
  if (paths === undefined) return publishedDiagnosis(session);
  const timeout = isValidTimeout(timeoutMs) ? timeoutMs : defaultDiagnosticTimeoutMs;
  const requested = [...new Set(paths.map((path) => resolve(session.context.root(), path)))];
  const checked = await Promise.all(requested.map(async (path) => ({
    path,
    diagnostics: await diagnosePath(session, path, timeout),
  })));
  const supported = checked.flatMap(({ path, diagnostics }) =>
    diagnostics ? [[path, diagnostics] as const] : []);
  return {
    diagnostics: Object.fromEntries(supported),
    checkedPaths: supported.map(([path]) => path),
    unsupportedPaths: checked.flatMap(({ path, diagnostics }) => diagnostics ? [] : [path]),
  };
}
