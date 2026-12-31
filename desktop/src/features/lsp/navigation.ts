import { hoverText, parseCompletion, parseSignatureHelp } from "./editor-parsing";
import { isFileUri, toPath, toUri } from "./file-uris";
import { parseLocations, parseWorkspaceEdits } from "./reply-parsing";
import type { Server } from "./server";
import { findServerWithDocument, type LspSession, serverWithDocument } from "./session";
import type {
  CallHierarchyCall,
  CallHierarchyItem,
  CallHierarchyRequest,
  Position,
  PreparedCallHierarchy,
  Range,
  Requests,
} from "./shared";
import { resolveSuggestions } from "./suggestions";

const invokedTriggerKind = 1;
const characterTriggerKind = 2;
const supersededMethods = [
  "textDocument/hover",
  "textDocument/signatureHelp",
  "textDocument/completion",
];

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

interface PositionRequest {
  position: Position;
  method: string;
  extra?: object;
}

function requestAtPosition<T>(session: LspSession, { position, method, extra = {} }: PositionRequest) {
  const { path, line, character } = position;
  const { rpc } = serverWithDocument(session, path);
  const params = { textDocument: { uri: toUri(path) }, position: { line, character }, ...extra };
  if (supersededMethods.includes(method)) return rpc.latest<T>(method, params, path);
  return rpc.request<T>(method, params);
}

export async function requestSemanticTokens(
  session: LspSession,
  { path, range }: Requests["semanticTokens"]["input"],
) {
  const server = serverWithDocument(session, path);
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
}

export async function prepareCallHierarchy(session: LspSession, position: Position): Promise<PreparedCallHierarchy> {
  if (!findServerWithDocument(session, position.path)?.supportsCallHierarchy) return { supported: false };
  const items = await requestAtPosition<ServerCallItem[] | null>(session, {
    position, method: "textDocument/prepareCallHierarchy",
  });
  return { supported: true, items: (items ?? []).flatMap(locateCallItem) };
}

export const callsFor = (
  session: LspSession,
  { path, item }: CallHierarchyRequest,
  direction: CallDirection,
) => requestCalls(serverWithDocument(session, path), item, direction);

export async function signatureHelpAt(
  session: LspSession,
  { triggerCharacter, ...position }: Requests["signatureHelp"]["input"],
) {
  const context = triggerCharacter
    ? { triggerKind: characterTriggerKind, triggerCharacter, isRetrigger: false }
    : { triggerKind: invokedTriggerKind, isRetrigger: false };
  return parseSignatureHelp(
    await requestAtPosition(session, {
      position, method: "textDocument/signatureHelp", extra: { context },
    }),
  );
}

export async function completionAt(session: LspSession, position: Position) {
  const server = serverWithDocument(session, position.path);
  server.rpc.cancelQueries(position.path, "completionItem/resolve");
  const reply = await requestAtPosition<any>(session, {
    position, method: "textDocument/completion", extra: { context: { triggerKind: invokedTriggerKind } },
  });
  const items = Array.isArray(reply) ? reply : reply?.items ?? [];
  if (server.capabilities?.completionProvider?.resolveProvider && items.length)
    await resolveSuggestions(server, position, items);
  return items.map(parseCompletion);
}

export async function hoverAt(session: LspSession, position: Position) {
  const result = await requestAtPosition<any>(session, { position, method: "textDocument/hover" });
  const contents = result ? hoverText(result.contents) : "";
  return contents
    ? { contents, range: result.range ?? undefined }
    : undefined;
}

export async function definitionAt(session: LspSession, position: Position) {
  return parseLocations(
    await requestAtPosition(session, { position, method: "textDocument/definition" }),
  );
}

export async function referencesAt(
  session: LspSession,
  { includeDeclaration = true, ...position }: Requests["references"]["input"],
) {
  return parseLocations(
    await requestAtPosition(session, {
      position, method: "textDocument/references", extra: { context: { includeDeclaration } },
    }),
  );
}

export async function renameAt(
  session: LspSession,
  { newName, ...position }: Requests["rename"]["input"],
) {
  const server = serverWithDocument(session, position.path);
  const changes = await requestAtPosition(session, {
    position, method: "textDocument/rename", extra: { newName },
  });
  return parseWorkspaceEdits(changes, server.documents, session.messages().invalidEdit);
}
