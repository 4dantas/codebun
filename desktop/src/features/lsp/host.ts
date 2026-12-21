import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Child, HostContext, Locale, FeatureService } from "../api/host";
import { hostMessages } from "./host-i18n";
import { documentChange } from "./document-changes";
import { resolveSuggestions } from "./suggestions";
import { Rpc } from "./client";
import { DiagnosticRead } from "./diagnostic-read";
import { createRestartBudget } from "./restart-budget";
import {
  availableInstaller,
  builtinConfig,
  builtinServers,
  commandCandidates,
  findBuiltin,
  resolveServerCommand,
} from "./server-catalog";
import type {
  CallHierarchyCall,
  CallHierarchyItem,
  CallHierarchyRequest,
  CodeAction,
  CodeLens,
  Command,
  CompletionItem,
  DocumentSymbol,
  Diagnostic,
  Diagnosis,
  InlayHint,
  Location,
  Notices,
  Position,
  PreparedCallHierarchy,
  Range,
  Requests,
  SemanticTokensLegend,
  ServerConfig,
  ServerState,
  SignatureHelp,
  SignatureInformation,
  SignatureParameter,
  TextEdit,
  WorkspaceSymbol,
} from "./shared";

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
const idleServerTimeoutMs = 2 * 60_000;
const requestTimeoutMs = 15_000;
const defaultDiagnosticTimeoutMs = 4000;
const installTimeoutMs = 10 * 60_000;
const installErrorLines = 3;
const installErrorLength = 400;
const invokedTriggerKind = 1;
const characterTriggerKind = 2;

const summarizeErrorOutput = (output: string) =>
  output.trim().split("\n").slice(-installErrorLines).join("\n").slice(-installErrorLength);

const extensionOf = (path: string) =>
  path.slice(path.lastIndexOf(".") + 1).toLowerCase();
const toUri = (path: string) => pathToFileURL(path).href;
const toPath = (uri: string) => {
  try {
    return fileURLToPath(uri);
  } catch {
    return decodeURIComponent(new URL(uri).pathname);
  }
};

const hoverText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map(hoverText).filter(Boolean).join("\n\n");
  if (content && typeof content === "object") {
    const { value, language } = content as {
      value?: string;
      language?: string;
    };
    if (typeof value === "string")
      return language ? `\`\`\`${language}\n${value}\n\`\`\`` : value;
  }
  return "";
};
const isFileUri = (uri: unknown): uri is string =>
  typeof uri === "string" && uri.startsWith("file:");

const parseLocations = (result: unknown): Location[] =>
  (Array.isArray(result) ? result : result ? [result] : []).flatMap(
    (location: any) => {
      const uri = location?.uri ?? location?.targetUri;
      const range =
        location?.range ??
        location?.targetSelectionRange ??
        location?.targetRange;
      return isFileUri(uri) && range ? [{ path: toPath(uri), range }] : [];
    },
  );
type ServerCallItem = Omit<CallHierarchyItem, "path">;
type ServerCall = { fromRanges: Range[] } & ({ from: ServerCallItem } | { to: ServerCallItem });
type CallDirection = "incomingCalls" | "outgoingCalls";

const locateCallItem = (item: ServerCallItem): CallHierarchyItem[] =>
  isFileUri(item.uri) ? [{ ...item, path: toPath(item.uri) }] : [];

async function requestCalls(
  server: Server,
  item: CallHierarchyItem,
  direction: CallDirection,
): Promise<CallHierarchyCall[]> {
  const { path, ...serverItem } = item;
  const calls = await server.rpc.request<ServerCall[] | null>(
    `callHierarchy/${direction}`,
    { item: serverItem },
  );
  return (calls ?? []).flatMap((call) =>
    locateCallItem("from" in call ? call.from : call.to).map((target) => ({
      item: target,
      sites: call.fromRanges.map((range) => ({ path: "from" in call ? target.path : path, range })),
    })),
  );
}

function parseWorkspaceEdits(workspaceEdit: any, server: Server, invalidEdit: string) {
  const editsByPath: Record<string, TextEdit[]> = {};
  const addEdits = (uri: unknown, edits: unknown, version?: number) => {
    if (!isFileUri(uri) || !Array.isArray(edits)) throw new Error(invalidEdit);
    const path = toPath(uri);
    if (version != null && server.documents.get(path) !== version) throw new Error(invalidEdit);
    for (const edit of edits) {
      if (!edit?.range || typeof edit.newText !== "string") throw new Error(invalidEdit);
      (editsByPath[path] ??= []).push({ range: edit.range, newText: edit.newText });
    }
  };
  for (const [uri, edits] of Object.entries(workspaceEdit?.changes ?? {}))
    addEdits(uri, edits);
  for (const change of workspaceEdit?.documentChanges ?? [])
    addEdits(change?.textDocument?.uri, change?.edits, change?.textDocument?.version);
  return editsByPath;
}

const parseWorkspaceSymbols = (result: unknown): WorkspaceSymbol[] =>
  (Array.isArray(result) ? result : []).flatMap((symbol: any) => {
    const uri = symbol?.location?.uri;
    if (!isFileUri(uri) || !symbol.name) return [];
    const hasContainer =
      typeof symbol.containerName === "string" && symbol.containerName;
    return [
      {
        name: String(symbol.name),
        kind: typeof symbol.kind === "number" ? symbol.kind : 0,
        container: hasContainer ? symbol.containerName : undefined,
        path: toPath(uri),
        line: symbol.location.range?.start?.line ?? 0,
      },
    ];
  });
const symbolLimit = 200;

const parseCodeActions = (result: unknown): CodeAction[] =>
  (Array.isArray(result) ? result : []).flatMap((action: any): CodeAction[] => {
    if (typeof action?.title !== "string" || action.disabled) return [];
    if (typeof action.command !== "string") return [action];
    const { title, command } = action;
    return [
      { title, command: { title, command, arguments: action.arguments } },
    ];
  });
const endsBefore = (earlier: Range, later: Range) =>
  earlier.end.line < later.start.line ||
  (earlier.end.line === later.start.line &&
    earlier.end.character < later.start.character);
const rangesOverlap = (first: Range, second: Range) =>
  !(endsBefore(first, second) || endsBefore(second, first));
const parseCompletion = (completion: any): CompletionItem => {
  const edit = completion.textEdit;
  const range = edit?.range ?? edit?.replace;
  return {
    label: String(completion.label ?? ""),
    kind: typeof completion.kind === "number" ? completion.kind : undefined,
    detail:
      typeof completion.detail === "string" ? completion.detail : undefined,
    insertText:
      typeof completion.insertText === "string"
        ? completion.insertText
        : undefined,
    textEdit:
      edit && range
        ? { range, newText: String(edit.newText ?? "") }
        : undefined,
    ...(typeof completion.sortText === "string" && { sortText: completion.sortText }),
    ...(typeof completion.filterText === "string" && { filterText: completion.filterText }),
    ...(Array.isArray(completion.additionalTextEdits) && { additionalTextEdits: completion.additionalTextEdits }),
    documentation: hoverText(completion.documentation) || undefined,
  };
};

const parseSignature = (signature: any): SignatureInformation => {
  const label = String(signature?.label ?? "");
  let searchFrom = 0;
  const parameters = (Array.isArray(signature?.parameters) ? signature.parameters : []).map(
    (parameter: any): SignatureParameter => {
      let start = 0;
      let end = 0;
      if (Array.isArray(parameter?.label)) [start, end] = parameter.label;
      else {
        const text = String(parameter?.label ?? "");
        const found = text ? label.indexOf(text, searchFrom) : -1;
        if (found >= 0) [start, end] = [found, found + text.length];
      }
      searchFrom = Math.max(searchFrom, end);
      return { start, end, documentation: hoverText(parameter?.documentation) || undefined };
    },
  );
  return {
    label,
    documentation: hoverText(signature?.documentation) || undefined,
    parameters,
    activeParameter:
      typeof signature?.activeParameter === "number" ? signature.activeParameter : undefined,
  };
};
const parseSignatureHelp = (help: any): SignatureHelp | undefined => {
  if (!Array.isArray(help?.signatures) || !help.signatures.length) return undefined;
  return {
    signatures: help.signatures.map(parseSignature),
    activeSignature: help.activeSignature ?? 0,
    activeParameter: help.activeParameter ?? 0,
  };
};

const normalizeExtensions = (extensions: unknown[]) => [
  ...new Set(
    extensions
      .map((extension) => String(extension).replace(/^\./, "").toLowerCase())
      .filter(Boolean),
  ),
];

const normalizeServerPatch = (
  patch: Partial<ServerConfig>,
): Partial<ServerConfig> => ({
  ...(typeof patch.name === "string" && patch.name.trim()
    ? { name: patch.name.trim() }
    : {}),
  ...(Array.isArray(patch.extensions)
    ? { extensions: normalizeExtensions(patch.extensions) }
    : {}),
  ...(Array.isArray(patch.command) && patch.command.length
    ? { command: patch.command.map(String) }
    : {}),
  ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
});

const newServerConfig = (id: string): ServerConfig => ({
  id,
  name: id,
  extensions: [],
  command: [],
  enabled: false,
});

const clientCapabilities = {
  textDocument: {
    synchronization: { didSave: false },
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    semanticTokens: {
      requests: { range: true, full: true },
      tokenTypes: [
        "namespace", "type", "class", "enum", "interface", "struct", "typeParameter",
        "parameter", "variable", "property", "enumMember", "event", "function",
        "method", "macro", "keyword", "modifier", "comment", "string", "number",
        "regexp", "operator", "decorator",
      ],
      tokenModifiers: [
        "declaration", "definition", "readonly", "static", "deprecated", "abstract",
        "async", "modification", "documentation", "defaultLibrary",
      ],
      formats: ["relative"],
      overlappingTokenSupport: false,
      multilineTokenSupport: false,
      augmentsSyntaxTokens: true,
    },
    completion: {
      completionItem: {
        snippetSupport: false,
        resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
        documentationFormat: ["plaintext", "markdown"],
      },
    },
    hover: { contentFormat: ["plaintext", "markdown"] },
    signatureHelp: {
      signatureInformation: {
        documentationFormat: ["plaintext", "markdown"],
        parameterInformation: { labelOffsetSupport: true },
        activeParameterSupport: true,
      },
      contextSupport: true,
    },
    definition: {},
    references: {},
    callHierarchy: {},
    rename: {},
    formatting: {},
    codeLens: {},
    inlayHint: { resolveSupport: { properties: ["textEdits"] } },
    codeAction: {
      codeActionLiteralSupport: {
        codeActionKind: {
          valueSet: [
            "",
            "quickfix",
            "refactor",
            "refactor.extract",
            "refactor.inline",
            "refactor.rewrite",
            "source",
            "source.organizeImports",
            "source.fixAll",
          ],
        },
      },
      isPreferredSupport: true,
      disabledSupport: true,
      dataSupport: true,
      resolveSupport: { properties: ["edit"] },
    },
    publishDiagnostics: { versionSupport: true },
  },
  workspace: {
    workspaceFolders: true,
    configuration: true,
    symbol: {},
    applyEdit: true,
    executeCommand: {},
  },
};

interface SemanticTokensProvider {
  legend: SemanticTokensLegend;
  range?: boolean | object;
  full?: boolean | { delta?: boolean };
}

interface DecorationCapabilities {
  documentSymbolProvider?: boolean | object;
  completionProvider?: { resolveProvider?: boolean };
  textDocumentSync?: number | { change?: number };
  codeLensProvider?: { resolveProvider?: boolean };
  inlayHintProvider?: boolean | { resolveProvider?: boolean };
}

interface InitializeResult {
  capabilities?: DecorationCapabilities & {
    semanticTokensProvider?: SemanticTokensProvider;
    callHierarchyProvider?: boolean | object;
  };
}

interface Server {
  config: ServerConfig;
  child: Child;
  rpc: Rpc;
  ready: Promise<void>;
  semanticTokens?: { legend: SemanticTokensLegend; request: "range" | "full" };
  documents: Map<string, number>;
  texts: Map<string, string>;
  pending: Map<string, { text: string }>;
  diagnosticReads: Map<string, DiagnosticRead>;
  supportsCallHierarchy: boolean;
  idle?: ReturnType<typeof setTimeout>;
  applying?: Record<string, TextEdit[]>;
  commandQueue?: Promise<void>;
  capabilities?: DecorationCapabilities;
}

function executeCommand(server: Server, command: Command, edits: Record<string, TextEdit[]> = {}) {
  const execution = (server.commandQueue ?? Promise.resolve()).then(async () => {
    server.applying = edits;
    try {
      await server.rpc.request("workspace/executeCommand", {
        command: command.command,
        arguments: command.arguments,
      });
      return edits;
    } finally {
      server.applying = undefined;
    }
  });
  server.commandQueue = execution.then(() => {}, () => {});
  return execution;
}

function createServerConfigStore(context: HostContext<Notices>) {
  const savedConfigs = (): Partial<ServerConfig>[] => {
    try {
      const parsed = JSON.parse(context.preference("servers") ?? "[]");
      if (Array.isArray(parsed)) return parsed;
    } catch {}
    return [];
  };
  const savedBuiltinPatch = (saved: Partial<ServerConfig>[], serverId: string) => {
    const patch = normalizeServerPatch(saved.find((config) => config.id === serverId) ?? {});
    if (patch.name === findBuiltin(serverId)?.legacyName) delete patch.name;
    return patch;
  };
  const read = (): ServerConfig[] => {
    const saved = savedConfigs();
    const builtins = builtinServers.map((builtin) => ({
      ...builtinConfig(builtin, context.locale()),
      ...savedBuiltinPatch(saved, builtin.id),
    }));
    const custom = saved
      .filter((config) => typeof config.id === "string" && !findBuiltin(config.id))
      .map((config) => ({
        ...newServerConfig(config.id!),
        ...normalizeServerPatch(config),
        id: config.id!,
      }));
    return [...builtins, ...custom];
  };
  const toSavedForm = ({ builtin: _, ...config }: ServerConfig): Partial<ServerConfig> => {
    const builtin = findBuiltin(config.id);
    if (!builtin) return config;
    const defaults = builtinConfig(builtin, context.locale());
    const changedFields = (["name", "extensions", "command", "enabled"] as const).filter(
      (field) => JSON.stringify(config[field]) !== JSON.stringify(defaults[field]),
    );
    return {
      id: config.id,
      ...Object.fromEntries(changedFields.map((field) => [field, config[field]])),
    };
  };
  const save = (configs: ServerConfig[]) =>
    context.setPreference("servers", JSON.stringify(configs.map(toSavedForm)));
  return { read, save };
}

function createDiagnosticsBoard(context: HostContext<Notices>) {
  const workspaceId = context.workspace().id;
  const published = new Map<string, { server: Server; items: Diagnostic[] }>();
  const publish = (path: string, diagnostics: Diagnostic[]) =>
    context.emit("diagnostics", { workspaceId, path, diagnostics });
  const clear = (path: string, server?: Server) => {
    if (server && published.get(path)?.server !== server) return;
    if (published.delete(path)) publish(path, []);
  };
  return {
    clear,
    clearFrom(server: Server) {
      for (const [path, received] of published)
        if (received.server === server) clear(path);
    },
    receive(server: Server, path: string, items: Diagnostic[]) {
      if (items.length) {
        published.set(path, { server, items });
        publish(path, items);
      } else if (published.get(path)?.server === server) clear(path);
    },
    of: (path: string) => published.get(path)?.items ?? [],
    all: () =>
      Object.fromEntries(
        [...published].map(([path, { items }]) => [path, items]),
      ),
  };
}

function createServerPool(
  context: HostContext<Notices>,
  messages: () => (typeof hostMessages)[Locale],
  diagnostics: ReturnType<typeof createDiagnosticsBoard>,
  reopen: (documents: [path: string, text: string][]) => void,
) {
  const servers = new Map<string, Server>();
  const errors = new Map<string, string>();
  const installingIds = new Set<string>();
  let releaseHold: (() => void) | undefined;
  const restarts = createRestartBudget();

  const editorDocuments = (server: Server): [path: string, text: string][] => [
    ...new Map([
      ...[...server.texts].filter(([path]) => !server.diagnosticReads.get(path)?.ownsDocument),
      ...[...server.pending].map(([path, { text }]) => [path, text] as const),
    ]),
  ];

  const isRunning = (server: Server) =>
    servers.get(server.config.id) === server;

  const releaseHoldWhenNothingIsOpen = () => {
    if (
      releaseHold &&
      ![...servers.values()].some((server) => server.documents.size)
    ) {
      releaseHold();
      releaseHold = undefined;
    }
  };

  const stop = (server: Server, error?: string) => {
    if (!isRunning(server)) return;
    clearTimeout(server.idle);
    servers.delete(server.config.id);
    server.pending.clear();
    for (const read of server.diagnosticReads.values()) read.end();
    server.diagnosticReads.clear();
    server.rpc.fail(error ?? "stopped");
    server.child.kill();
    diagnostics.clearFrom(server);
    server.documents.clear();
    server.texts.clear();
    if (error) errors.set(server.config.id, error);
    context.emit("server", { id: server.config.id, running: false, error });
    releaseHoldWhenNothingIsOpen();
  };

  const stopWhenIdle = (server: Server) => {
    clearTimeout(server.idle);
    if (!server.documents.size && !server.pending.size) {
      const runCallback = context.callback ?? ((work: () => unknown) => work());
      server.idle = setTimeout(
        () => runCallback(() => stop(server)),
        idleServerTimeoutMs,
      );
    }
    releaseHoldWhenNothingIsOpen();
  };

  const receiveDiagnostics = (server: Server, params: any) => {
    if (!isRunning(server) || !isFileUri(params?.uri)) return;
    let path: string;
    try {
      path = toPath(params.uri);
    } catch {
      return;
    }
    const version = server.documents.get(path);
    if (
      version !== undefined &&
      typeof params.version === "number" &&
      params.version < version
    )
      return;
    const items = Array.isArray(params.diagnostics)
      ? (params.diagnostics as Diagnostic[])
      : [];
    server.diagnosticReads.get(path)?.receive(items);
    diagnostics.receive(server, path, items);
  };

  const answerServerRequests = (
    server: Server,
    folder: { uri: string; name: string },
  ) => {
    const { rpc } = server;
    rpc.on("textDocument/publishDiagnostics", (params) =>
      receiveDiagnostics(server, params),
    );
    rpc.on("workspace/configuration", (params) =>
      (params?.items ?? []).map(() => null),
    );
    rpc.on("workspace/workspaceFolders", () => [folder]);
    rpc.on("client/registerCapability", () => null);
    rpc.on("client/unregisterCapability", () => null);
    rpc.on("window/workDoneProgress/create", () => null);
    rpc.on("workspace/applyEdit", (params) => {
      if (!server.applying) return { applied: false };
      for (const [path, edits] of Object.entries(
        parseWorkspaceEdits(params?.edit, server, messages().invalidEdit),
      ))
        (server.applying[path] ??= []).push(...edits);
      return { applied: true };
    });
  };

  const reportUnexpectedExit = (
    server: Server,
    code: number | null,
    stderr: string,
  ) => {
    if (!isRunning(server)) return;
    const lastErrorLine = stderr.trim().split("\n").at(-1) ?? "";
    const reason = `${server.config.name}: ${lastErrorLine || messages().exited(code)}`;
    const documents = editorDocuments(server);
    stop(server, reason);
    context.toast("error", reason);
    if (documents.length && restarts.take(server.config.id)) reopen(documents);
  };

  const initialize = (server: Server, folder: { uri: string; name: string }) =>
    server.rpc
      .request<InitializeResult | null>("initialize", {
        processId: null,
        rootUri: folder.uri,
        workspaceFolders: [folder],
        capabilities: clientCapabilities,
      })
      .then((reply) => {
        if (!isRunning(server)) return;
        server.capabilities = reply?.capabilities;
        server.supportsCallHierarchy = Boolean(reply?.capabilities?.callHierarchyProvider);
        const provider = reply?.capabilities?.semanticTokensProvider;
        if (provider?.legend && (provider.range || provider.full)) {
          server.semanticTokens = {
            legend: provider.legend,
            request: provider.range ? "range" : "full",
          };
        }
        server.rpc.notify("initialized", {});
        errors.delete(server.config.id);
        context.emit("server", { id: server.config.id, running: true });
      })
      .catch((error: unknown) => {
        stop(server, error instanceof Error ? error.message : String(error));
        throw error;
      });

  const start = (config: ServerConfig): Server => {
    const command = resolveServerCommand(config, context.root(), context);
    if (!command) {
      const names = commandCandidates(config).map(([name = ""]) => name);
      throw new Error(`${config.name}: ${messages().notInstalled(names.join(", "))}`);
    }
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
    child.onExit((code, stderr) => reportUnexpectedExit(server, code, stderr));
    answerServerRequests(server, folder);
    server.ready = initialize(server, folder);
    servers.set(config.id, server);
    return server;
  };

  const runInstaller = async (command: string[]) => {
    try {
      const { code, stderr } = await context.exec(command, { timeoutMs: installTimeoutMs });
      return code === 0 ? undefined : summarizeErrorOutput(stderr) || messages().exited(code);
    } catch (error) {
      return summarizeErrorOutput(error instanceof Error ? error.message : String(error));
    }
  };

  const install = async (config: ServerConfig) => {
    if (installingIds.has(config.id)) return;
    const installer = availableInstaller(config.id, context);
    if (!installer) throw new Error(messages().noInstaller(config.name));
    installingIds.add(config.id);
    errors.delete(config.id);
    const release = context.hold();
    try {
      const failure = await runInstaller(installer.executableCommand);
      const error =
        failure === undefined ? undefined : messages().installFailed(config.name, failure);
      if (error) errors.set(config.id, error);
      context.emit("server", { id: config.id, running: servers.has(config.id), error });
    } finally {
      installingIds.delete(config.id);
      release();
    }
  };

  return {
    install,
    start,
    stop,
    stopWhenIdle,
    isRunning,
    get: (id: string) => servers.get(id),
    running: () => [...servers.values()],
    holdWorkspace() {
      releaseHold ??= context.hold();
    },
    forgetError(id: string) {
      errors.delete(id);
      restarts.reset(id);
    },
    stateOf: (config: ServerConfig): ServerState => ({
      ...config,
      found: resolveServerCommand(config, context.root(), context)?.[0],
      running: servers.has(config.id),
      error: errors.get(config.id),
      installCommand: availableInstaller(config.id, context)?.command,
      installing: installingIds.has(config.id) || undefined,
    }),
  };
}

const service: FeatureService<Requests, Notices> = (context) => {
  const messages = () => hostMessages[context.locale()];
  const configs = createServerConfigStore(context);
  const diagnostics = createDiagnosticsBoard(context);
  const pool = createServerPool(context, messages, diagnostics, (documents) => {
    for (const [path, text] of documents) void openDocument({ path, text })?.catch(() => {});
  });
  let disposed = false;

  const serverConfigFor = (path: string) =>
    configs
      .read()
      .find(
        (config) =>
          config.enabled && config.extensions.includes(extensionOf(path)),
      );

  const findServerWithDocument = (path: string) =>
    pool.running().find((candidate) => candidate.documents.has(path));

  const serverWithDocument = (path: string) => {
    const server = findServerWithDocument(path);
    if (!server) throw new Error(messages().fileNotOpen);
    return server;
  };

  const syncDocument = (server: Server, path: string, text: string) => {
    const version = (server.documents.get(path) ?? 0) + 1;
    const previous = server.texts.get(path);
    server.rpc.cancelQueries(path);
    server.texts.set(path, text);
    server.documents.set(path, version);
    clearTimeout(server.idle);
    const textDocument = { uri: toUri(path), version };
    if (version > 1) {
      const sync = server.capabilities?.textDocumentSync;
      const mode = typeof sync === "number" ? sync : sync?.change;
      if (mode === 0) return;
      const incrementalSync = 2;
      const change = mode === incrementalSync && previous !== undefined
        ? documentChange(previous, text)
        : { text };
      server.rpc.notify("textDocument/didChange", {
        textDocument,
        contentChanges: [change],
      });
      return;
    }
    const languageId = languageIds[extensionOf(path)] ?? extensionOf(path);
    server.rpc.notify("textDocument/didOpen", {
      textDocument: { ...textDocument, languageId, text },
    });
  };

  const requestAtPosition = <T>(
    { path, line, character }: Position,
    method: string,
    extra: object = {},
  ) => {
    const { rpc } = serverWithDocument(path);
    const params = { textDocument: { uri: toUri(path) }, position: { line, character }, ...extra };
    if (method === "textDocument/hover" || method === "textDocument/signatureHelp" || method === "textDocument/completion")
      return rpc.latest<T>(method, params, path);
    return rpc.request<T>(method, params);
  };

  const requestSemanticTokens = async ({ path, range }: Requests["semanticTokens"]["input"]) => {
    const server = serverWithDocument(path);
    const provider = server.semanticTokens;
    if (!provider) return undefined;
    const version = server.documents.get(path);
    const textDocument = { uri: toUri(path) };
    const params = provider.request === "range" ? { textDocument, range } : { textDocument };
    const tokens = await server.rpc.request<{ data: number[] } | null>(
      `textDocument/semanticTokens/${provider.request}`,
      params, path,
    );
    if (server.documents.get(path) !== version) return undefined;
    return { legend: provider.legend, data: tokens?.data ?? [] };
  };

  const prepareCallHierarchy = async (position: Position): Promise<PreparedCallHierarchy> => {
    if (!findServerWithDocument(position.path)?.supportsCallHierarchy) return { supported: false };
    const items = await requestAtPosition<ServerCallItem[] | null>(position, "textDocument/prepareCallHierarchy");
    return { supported: true, items: (items ?? []).flatMap(locateCallItem) };
  };

  const callsFor = ({ path, item }: CallHierarchyRequest, direction: CallDirection) =>
    requestCalls(serverWithDocument(path), item, direction);

  const withChange = (
    current: ServerConfig[],
    { id, remove, ...patch }: Requests["configure"]["input"],
  ) => {
    if (remove)
      return current.filter((config) => config.id !== id || config.builtin);
    const changes = normalizeServerPatch(patch);
    if (current.some((config) => config.id === id))
      return current.map((config) =>
        config.id === id ? { ...config, ...changes } : config,
      );
    return [
      ...current,
      { ...newServerConfig(String(id)), enabled: true, ...changes },
    ];
  };

  const configure = (input: Requests["configure"]["input"]) => {
    const next = withChange(configs.read(), input);
    configs.save(next);
    const running = pool.get(input.id);
    if (running && (input.remove || input.enabled === false || input.command))
      pool.stop(running);
    pool.forgetError(input.id);
    return next.map(pool.stateOf);
  };

  const listServers = () => configs.read().map(pool.stateOf);

  const installServer = async (serverId: string) => {
    const config = configs.read().find((candidate) => candidate.id === serverId);
    if (config) await pool.install(config);
    return listServers();
  };

  const signatureHelpAt = async ({
    triggerCharacter,
    ...position
  }: Requests["signatureHelp"]["input"]) =>
    parseSignatureHelp(
      await requestAtPosition(position, "textDocument/signatureHelp", {
        context: triggerCharacter
          ? { triggerKind: characterTriggerKind, triggerCharacter, isRetrigger: false }
          : { triggerKind: invokedTriggerKind, isRetrigger: false },
      }),
    );

  const textReopenedByReplacement = (crashed: Server, path: string) => {
    const replacement = pool.get(crashed.config.id);
    return replacement === crashed ? undefined : replacement?.pending.get(path)?.text;
  };

  const openDocument = async ({ path, text }: Requests["open"]["input"]): Promise<Requests["open"]["output"]> => {
    if (disposed) return undefined;
    const config = serverConfigFor(path);
    if (!config) return undefined;
    const server = pool.get(config.id) ?? pool.start(config);
    const opening = { text };
    server.pending.set(path, opening);
    clearTimeout(server.idle);
    const isLatestOpening = () => server.pending.get(path) === opening;
    try {
      await server.ready;
      if (!isLatestOpening() || !pool.isRunning(server)) return undefined;
      pool.holdWorkspace();
      const read = server.diagnosticReads.get(path);
      if (read) read.ownsDocument = false;
      syncDocument(server, path, opening.text);
      return server.semanticTokens
        ? { server: config.id, semanticTokens: true as const }
        : { server: config.id };
    } catch (error) {
      const reopenedText = textReopenedByReplacement(server, path);
      if (reopenedText === undefined) throw error;
      return openDocument({ path, text: reopenedText });
    } finally {
      if (isLatestOpening()) {
        server.pending.delete(path);
        if (pool.isRunning(server)) pool.stopWhenIdle(server);
      }
    }
  };

  const changeDocument = (path: string, text: string) => {
    const opening = pool
      .running()
      .find((server) => !server.documents.has(path) && server.pending.has(path))
      ?.pending.get(path);
    if (opening) opening.text = text;
    else syncDocument(serverWithDocument(path), path, text);
  };

  const closeServerDocument = (server: Server, path: string) => {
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
  };

  const closeDocument = (path: string) => {
    for (const server of pool.running()) closeServerDocument(server, path);
    diagnostics.clear(path);
  };

  const inspectDocument = async (
    server: Server,
    path: string,
    timeoutMs: number,
    diskText?: string,
  ): Promise<Diagnostic[]> => {
    const existingRead = server.diagnosticReads.get(path);
    const isEditorDocument = server.pending.has(path) ||
      (server.documents.has(path) && !existingRead?.ownsDocument);
    if (isEditorDocument) return diagnostics.of(path);
    if (!existingRead && diskText === undefined)
      return diagnostics.of(path);

    const read = existingRead ?? new DiagnosticRead();
    read.readers++;
    try {
      if (!existingRead && diskText !== undefined) {
        server.diagnosticReads.set(path, read);
        pool.holdWorkspace();
        syncDocument(server, path, diskText);
      }
      return await read.waitForPublication(timeoutMs);
    } finally {
      read.readers--;
      if (!read.readers && server.diagnosticReads.get(path) === read) {
        server.diagnosticReads.delete(path);
        if (read.ownsDocument && !server.pending.has(path)) {
          closeServerDocument(server, path);
          diagnostics.clear(path, server);
        }
        read.end();
      }
    }
  };

  const diagnosePath = async (path: string, timeoutMs: number) => {
    if (disposed) return undefined;
    const openServer = findServerWithDocument(path);
    if (openServer) return inspectDocument(openServer, path, timeoutMs);
    if (!serverConfigFor(path)) return null;
    const text = await context.readFile(path);
    if (text === undefined || disposed) return undefined;
    const config = serverConfigFor(path);
    if (!config) return null;
    const server = findServerWithDocument(path) ?? pool.get(config.id) ?? pool.start(config);
    await server.ready;
    if (!pool.isRunning(server)) return undefined;
    return inspectDocument(server, path, timeoutMs, text);
  };

  const diagnose = async (
    { paths, timeoutMs }: Requests["diagnose"]["input"] = {},
  ): Promise<Diagnosis> => {
    if (paths === undefined) {
      const published = diagnostics.all();
      return { diagnostics: published, checkedPaths: Object.keys(published), unsupportedPaths: [] };
    }
    const timeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? timeoutMs
      : defaultDiagnosticTimeoutMs;
    const requested = [...new Set(paths.map((path) => resolve(context.root(), path)))];
    const checked = await Promise.all(requested.map(async (path) => ({
      path,
      diagnostics: await diagnosePath(path, timeout),
    })));
    const supported = checked.flatMap(({ path, diagnostics }) =>
      diagnostics ? [[path, diagnostics] as const] : []);
    return {
      diagnostics: Object.fromEntries(supported),
      checkedPaths: supported.map(([path]) => path),
      unsupportedPaths: checked.flatMap(({ path, diagnostics }) => diagnostics ? [] : [path]),
    };
  };

  const searchSymbols = async (query: string) => {
    const replies = await Promise.allSettled(
      pool.running().map(async (server) => {
        await server.ready;
        return server.rpc.request<unknown>("workspace/symbol", { query });
      }),
    );
    const answered = replies.flatMap((reply) =>
      reply.status === "fulfilled" ? [parseWorkspaceSymbols(reply.value)] : [],
    );
    return answered.length ? answered.flat().slice(0, symbolLimit) : undefined;
  };

  const codeActionsFor = async ({
    path,
    range,
    only,
  }: Requests["codeAction"]["input"]) => {
    const server = serverWithDocument(path);
    const overlapping = diagnostics
      .of(path)
      .filter((diagnostic) => rangesOverlap(diagnostic.range, range));
    return parseCodeActions(
      await server.rpc.request("textDocument/codeAction", {
        textDocument: { uri: toUri(path) },
        range,
        context: { diagnostics: overlapping, triggerKind: 1, ...(only && { only: [only] }) },
      }),
    );
  };

  const applyCodeAction = async ({
    path,
    action,
  }: Requests["codeActionApply"]["input"]) => {
    const server = serverWithDocument(path);
    const resolved: CodeAction =
      !action.edit && action.data !== undefined
        ? ((await server.rpc.request<CodeAction | null>(
            "codeAction/resolve",
            action,
          )) ?? action)
        : action;
    const edits = parseWorkspaceEdits(resolved.edit, server, messages().invalidEdit);
    return resolved.command ? executeCommand(server, resolved.command, edits) : edits;
  };

  const codeLensesFor = async ({ path }: Requests["codeLens"]["input"]) => {
    const server = serverWithDocument(path);
    if (!server.capabilities?.codeLensProvider) return [];
    return (await server.rpc.latest<CodeLens[]>("textDocument/codeLens", {
      textDocument: { uri: toUri(path) },
    }, path)) ?? [];
  };

  const resolveCodeLens = async ({ path, lens }: Requests["codeLensResolve"]["input"]) => {
    const server = serverWithDocument(path);
    if (lens.command || !server.capabilities?.codeLensProvider?.resolveProvider) return lens;
    return (await server.rpc.request<CodeLens | null>("codeLens/resolve", lens)) ?? lens;
  };

  const inlayHintsFor = async ({ path, range }: Requests["inlayHint"]["input"]) => {
    const server = serverWithDocument(path);
    if (!server.capabilities?.inlayHintProvider) return [];
    return (await server.rpc.latest<InlayHint[]>("textDocument/inlayHint", {
      textDocument: { uri: toUri(path) },
      range,
    }, path)) ?? [];
  };

  const resolveInlayHint = async ({ path, hint }: Requests["inlayHintResolve"]["input"]) => {
    const server = serverWithDocument(path);
    const provider = server.capabilities?.inlayHintProvider;
    if (typeof provider !== "object" || !provider?.resolveProvider) return hint;
    return (await server.rpc.request<InlayHint | null>("inlayHint/resolve", hint)) ?? hint;
  };

  return {
    handlers: {
      servers: listServers,
      configure,
      install: ({ id }) => installServer(id),
      signatureHelp: signatureHelpAt,
      open: openDocument,
      change: ({ path, text }) => changeDocument(path, text),
      close: ({ path }) => closeDocument(path),
      documentSymbols: async ({ path }) => {
        const server = serverWithDocument(path);
        if (!server.capabilities?.documentSymbolProvider) return undefined;
        const symbols = await server.rpc.latest<DocumentSymbol[]>("textDocument/documentSymbol", {
          textDocument: { uri: toUri(path) },
        }, path);
        return symbols ?? undefined;
      },
      completion: async (position) => {
        const server = serverWithDocument(position.path);
        server.rpc.cancelQueries(position.path, "completionItem/resolve");
        const reply = await requestAtPosition<any>(position, "textDocument/completion", {
          context: { triggerKind: 1 },
        });
        const items = Array.isArray(reply) ? reply : reply?.items ?? [];
        if (server.capabilities?.completionProvider?.resolveProvider && items.length)
          await resolveSuggestions(server, position, items);
        return items.map(parseCompletion);
      },
      hover: async (position) => {
        const result = await requestAtPosition<any>(
          position,
          "textDocument/hover",
        );
        const contents = result ? hoverText(result.contents) : "";
        return contents
          ? { contents, range: result.range ?? undefined }
          : undefined;
      },
      semanticTokens: requestSemanticTokens,
      definition: async (position) =>
        parseLocations(
          await requestAtPosition(position, "textDocument/definition"),
        ),
      references: async ({ includeDeclaration = true, ...position }) =>
        parseLocations(
          await requestAtPosition(position, "textDocument/references", {
            context: { includeDeclaration },
          }),
        ),
      prepareCallHierarchy,
      "callHierarchy/incomingCalls": (request) => callsFor(request, "incomingCalls"),
      "callHierarchy/outgoingCalls": (request) => callsFor(request, "outgoingCalls"),
      rename: async ({ newName, ...position }) => {
        const server = serverWithDocument(position.path);
        const changes = await requestAtPosition(position, "textDocument/rename", { newName });
        return parseWorkspaceEdits(changes, server, messages().invalidEdit);
      },
      format: async ({ path, tabSize, insertSpaces }) =>
        (await serverWithDocument(path).rpc.request<TextEdit[] | null>(
          "textDocument/formatting",
          {
            textDocument: { uri: toUri(path) },
            options: { tabSize, insertSpaces },
          },
        )) ?? [],
      symbols: ({ query }) => searchSymbols(query),
      codeAction: codeActionsFor,
      codeActionApply: applyCodeAction,
      codeLens: codeLensesFor,
      codeLensResolve: resolveCodeLens,
      codeLensExecute: ({ path, command }) => executeCommand(serverWithDocument(path), command),
      inlayHint: inlayHintsFor,
      inlayHintResolve: resolveInlayHint,
      problems: () => diagnostics.all(),
      diagnose,
    },
    dispose() {
      disposed = true;
      for (const server of pool.running()) pool.stop(server);
    },
  };
};

export default service;
