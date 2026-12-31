import type { HostContext } from "../api/host";
import { Rpc } from "./client";
import { clientCapabilities } from "./client-capabilities";
import type { createDiagnosticsBoard } from "./diagnostics-board";
import { isFileUri, toPath, toUri } from "./file-uris";
import type { hostMessages } from "./host-i18n";
import { parseWorkspaceEdits } from "./reply-parsing";
import type { InitializeResult, Server } from "./server";
import { commandCandidates, resolveServerCommand } from "./server-catalog";
import type { Diagnostic, Notices, ServerConfig } from "./shared";

const requestTimeoutMs = 15_000;

export interface LaunchHost {
  context: HostContext<Notices>;
  messages: () => (typeof hostMessages)[keyof typeof hostMessages];
  diagnostics: ReturnType<typeof createDiagnosticsBoard>;
  errors: Map<string, string>;
  isRunning: (server: Server) => boolean;
  stop: (server: Server, error?: string) => void;
  handleExit: (server: Server, code: number | null, stderr: string) => void;
}

interface WorkspaceRoot {
  uri: string;
  name: string;
}

function readDocumentPath(uri: unknown) {
  if (!isFileUri(uri)) return undefined;
  try {
    return toPath(uri);
  } catch {
    return undefined;
  }
}

const isOutdated = (server: Server, path: string, version: unknown) => {
  const current = server.documents.get(path);
  return current !== undefined && typeof version === "number" && version < current;
};

function receiveDiagnostics(host: LaunchHost, server: Server, params: any) {
  if (!host.isRunning(server)) return;
  const path = readDocumentPath(params?.uri);
  if (path === undefined || isOutdated(server, path, params.version)) return;
  const items = Array.isArray(params.diagnostics)
    ? (params.diagnostics as Diagnostic[])
    : [];
  server.diagnosticReads.get(path)?.receive(items);
  host.diagnostics.receive(server, path, items);
}

function applyServerEdit(host: LaunchHost, server: Server, params: any) {
  if (!server.applying) return { applied: false };
  for (const [path, edits] of Object.entries(
    parseWorkspaceEdits(params?.edit, server.documents, host.messages().invalidEdit),
  ))
    (server.applying[path] ??= []).push(...edits);
  return { applied: true };
}

function answerServerRequests(host: LaunchHost, server: Server, folder: WorkspaceRoot) {
  const { rpc } = server;
  rpc.on("textDocument/publishDiagnostics", (params) =>
    receiveDiagnostics(host, server, params),
  );
  rpc.on("workspace/configuration", (params) =>
    (params?.items ?? []).map(() => null),
  );
  rpc.on("workspace/workspaceFolders", () => [folder]);
  rpc.on("client/registerCapability", () => null);
  rpc.on("client/unregisterCapability", () => null);
  rpc.on("window/workDoneProgress/create", () => null);
  rpc.on("workspace/applyEdit", (params) => applyServerEdit(host, server, params));
}

function adoptCapabilities(server: Server, reply: InitializeResult | null) {
  server.capabilities = reply?.capabilities;
  server.supportsCallHierarchy = Boolean(reply?.capabilities?.callHierarchyProvider);
  const provider = reply?.capabilities?.semanticTokensProvider;
  if (provider?.legend && (provider.range || provider.full)) {
    server.semanticTokens = {
      legend: provider.legend,
      request: provider.range ? "range" : "full",
    };
  }
}

function initialize(host: LaunchHost, server: Server, folder: WorkspaceRoot) {
  return server.rpc
    .request<InitializeResult | null>("initialize", {
      processId: null,
      rootUri: folder.uri,
      workspaceFolders: [folder],
      capabilities: clientCapabilities,
    })
    .then((reply) => {
      if (!host.isRunning(server)) return;
      adoptCapabilities(server, reply);
      server.rpc.notify("initialized", {});
      host.errors.delete(server.config.id);
      host.context.emit("server", { id: server.config.id, running: true });
    })
    .catch((error: unknown) => {
      host.stop(server, error instanceof Error ? error.message : String(error));
      throw error;
    });
}

function requireServerCommand({ context, messages }: LaunchHost, config: ServerConfig) {
  const command = resolveServerCommand(config, context.root(), context);
  if (command) return command;
  const names = commandCandidates(config).map(([name = ""]) => name);
  throw new Error(`${config.name}: ${messages().notInstalled(names.join(", "))}`);
}

export function launchServer(
  host: LaunchHost,
  config: ServerConfig,
  register: (server: Server) => void,
): Server {
  const { context } = host;
  const command = requireServerCommand(host, config);
  const folder = {
    uri: toUri(context.root()),
    name: context.workspace().name,
  };
  const child = context.spawn(command);
  const rpc = new Rpc((chunk) => child.write(chunk), requestTimeoutMs);
  const server: Server = {
    config,
    child,
    rpc,
    documents: new Map(),
    texts: new Map(),
    pending: new Map(),
    diagnosticReads: new Map(),
    supportsCallHierarchy: false,
    ready: Promise.resolve(),
  };
  child.onData((chunk) => rpc.feed(chunk));
  child.onExit((code, stderr) => host.handleExit(server, code, stderr));
  answerServerRequests(host, server, folder);
  server.ready = initialize(host, server, folder);
  register(server);
  return server;
}
