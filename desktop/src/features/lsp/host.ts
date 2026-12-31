import type { FeatureService, Handlers } from "../api/host";
import {
  applyCodeAction,
  codeActionsFor,
  codeLensesFor,
  executeCodeLens,
  inlayHintsFor,
  resolveCodeLens,
  resolveInlayHint,
} from "./code-insights";
import { diagnose } from "./diagnosis";
import { createDiagnosticsBoard } from "./diagnostics-board";
import { documentSymbolsOf, formatDocument, searchSymbols } from "./document-queries";
import { changeDocument, closeDocument, openDocument } from "./documents";
import { hostMessages } from "./host-i18n";
import {
  callsFor,
  completionAt,
  definitionAt,
  hoverAt,
  prepareCallHierarchy,
  referencesAt,
  renameAt,
  requestSemanticTokens,
  signatureHelpAt,
} from "./navigation";
import { createServerConfigStore } from "./server-configs";
import { ServerPool } from "./server-pool";
import { configureServer, installServer, listServers } from "./server-settings";
import type { LspSession } from "./session";
import type { Notices, Requests } from "./shared";

function createHandlers(session: LspSession) {
  return {
    servers: () => listServers(session),
    configure: (input) => configureServer(session, input),
    install: ({ id }) => installServer(session, id),
    signatureHelp: (input) => signatureHelpAt(session, input),
    open: (input) => openDocument(session, input),
    change: ({ path, text }) => changeDocument(session, path, text),
    close: ({ path }) => closeDocument(session, path),
    documentSymbols: (input) => documentSymbolsOf(session, input),
    completion: (position) => completionAt(session, position),
    hover: (position) => hoverAt(session, position),
    semanticTokens: (input) => requestSemanticTokens(session, input),
    definition: (position) => definitionAt(session, position),
    references: (input) => referencesAt(session, input),
    prepareCallHierarchy: (position) => prepareCallHierarchy(session, position),
    "callHierarchy/incomingCalls": (request) => callsFor(session, request, "incomingCalls"),
    "callHierarchy/outgoingCalls": (request) => callsFor(session, request, "outgoingCalls"),
    rename: (input) => renameAt(session, input),
    format: (input) => formatDocument(session, input),
    symbols: ({ query }) => searchSymbols(session, query),
    codeAction: (input) => codeActionsFor(session, input),
    codeActionApply: (input) => applyCodeAction(session, input),
    codeLens: (input) => codeLensesFor(session, input),
    codeLensResolve: (input) => resolveCodeLens(session, input),
    codeLensExecute: (input) => executeCodeLens(session, input),
    inlayHint: (input) => inlayHintsFor(session, input),
    inlayHintResolve: (input) => resolveInlayHint(session, input),
    problems: () => session.diagnostics.all(),
    diagnose: (input) => diagnose(session, input),
  } satisfies Handlers<Requests>;
}

const service: FeatureService<Requests, Notices> = (context) => {
  const messages = () => hostMessages[context.locale()];
  const diagnostics = createDiagnosticsBoard(context);
  let disposed = false;
  const session: LspSession = {
    context,
    messages,
    configs: createServerConfigStore(context),
    diagnostics,
    pool: new ServerPool({
      context,
      messages,
      diagnostics,
      reopen: (documents) => {
        for (const [path, text] of documents)
          void openDocument(session, { path, text })?.catch(() => {});
      },
    }),
    isDisposed: () => disposed,
  };
  return {
    handlers: createHandlers(session),
    dispose() {
      disposed = true;
      for (const server of session.pool.running()) session.pool.stop(server);
    },
  };
};

export default service;
