import { toUri } from "./file-uris";
import { parseCodeActions, parseWorkspaceEdits } from "./reply-parsing";
import { executeCommand, type Server } from "./server";
import { type LspSession, serverWithDocument } from "./session";
import type { CodeAction, CodeLens, InlayHint, Range, Requests } from "./shared";

const endsBefore = (earlier: Range, later: Range) =>
  earlier.end.line < later.start.line ||
  (earlier.end.line === later.start.line &&
    earlier.end.character < later.start.character);
const rangesOverlap = (first: Range, second: Range) =>
  !(endsBefore(first, second) || endsBefore(second, first));

export async function codeActionsFor(
  session: LspSession,
  { path, range, only }: Requests["codeAction"]["input"],
) {
  const server = serverWithDocument(session, path);
  const overlapping = session.diagnostics
    .of(path)
    .filter((diagnostic) => rangesOverlap(diagnostic.range, range));
  return parseCodeActions(
    await server.rpc.request("textDocument/codeAction", {
      textDocument: { uri: toUri(path) },
      range,
      context: { diagnostics: overlapping, triggerKind: 1, ...(only && { only: [only] }) },
    }),
  );
}

async function resolveCodeAction(server: Server, action: CodeAction): Promise<CodeAction> {
  if (action.edit || action.data === undefined) return action;
  return (await server.rpc.request<CodeAction | null>("codeAction/resolve", action)) ?? action;
}

export async function applyCodeAction(
  session: LspSession,
  { path, action }: Requests["codeActionApply"]["input"],
) {
  const server = serverWithDocument(session, path);
  const resolved = await resolveCodeAction(server, action);
  const edits = parseWorkspaceEdits(resolved.edit, server.documents, session.messages().invalidEdit);
  return resolved.command ? executeCommand(server, resolved.command, edits) : edits;
}

export async function codeLensesFor(session: LspSession, { path }: Requests["codeLens"]["input"]) {
  const server = serverWithDocument(session, path);
  if (!server.capabilities?.codeLensProvider) return [];
  return (await server.rpc.latest<CodeLens[]>("textDocument/codeLens", {
    textDocument: { uri: toUri(path) },
  }, path)) ?? [];
}

export async function resolveCodeLens(session: LspSession, { path, lens }: Requests["codeLensResolve"]["input"]) {
  const server = serverWithDocument(session, path);
  if (lens.command || !server.capabilities?.codeLensProvider?.resolveProvider) return lens;
  return (await server.rpc.request<CodeLens | null>("codeLens/resolve", lens)) ?? lens;
}

export const executeCodeLens = (session: LspSession, { path, command }: Requests["codeLensExecute"]["input"]) =>
  executeCommand(serverWithDocument(session, path), command);

export async function inlayHintsFor(session: LspSession, { path, range }: Requests["inlayHint"]["input"]) {
  const server = serverWithDocument(session, path);
  if (!server.capabilities?.inlayHintProvider) return [];
  return (await server.rpc.latest<InlayHint[]>("textDocument/inlayHint", {
    textDocument: { uri: toUri(path) },
    range,
  }, path)) ?? [];
}

export async function resolveInlayHint(session: LspSession, { path, hint }: Requests["inlayHintResolve"]["input"]) {
  const server = serverWithDocument(session, path);
  const provider = server.capabilities?.inlayHintProvider;
  if (typeof provider !== "object" || !provider?.resolveProvider) return hint;
  return (await server.rpc.request<InlayHint | null>("inlayHint/resolve", hint)) ?? hint;
}
