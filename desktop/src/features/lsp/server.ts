import type { Child } from "../api/host";
import type { Rpc } from "./client";
import type { DiagnosticRead } from "./diagnostic-read";
import type {
  Command,
  SemanticTokensLegend,
  ServerConfig,
  TextEdit,
} from "./shared";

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

export interface InitializeResult {
  capabilities?: DecorationCapabilities & {
    semanticTokensProvider?: SemanticTokensProvider;
    callHierarchyProvider?: boolean | object;
  };
}

export interface Server {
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

export function executeCommand(server: Server, command: Command, edits: Record<string, TextEdit[]> = {}) {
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
