import { toUri } from "./file-uris";
import { firstSymbols, parseWorkspaceSymbols } from "./reply-parsing";
import { type LspSession, serverWithDocument } from "./session";
import type { DocumentSymbol, Requests, TextEdit } from "./shared";

export async function documentSymbolsOf(session: LspSession, { path }: Requests["documentSymbols"]["input"]) {
  const server = serverWithDocument(session, path);
  if (!server.capabilities?.documentSymbolProvider) return undefined;
  const symbols = await server.rpc.latest<DocumentSymbol[]>("textDocument/documentSymbol", {
    textDocument: { uri: toUri(path) },
  }, path);
  return symbols ?? undefined;
}

export async function formatDocument(
  session: LspSession,
  { path, tabSize, insertSpaces }: Requests["format"]["input"],
) {
  return (await serverWithDocument(session, path).rpc.request<TextEdit[] | null>(
    "textDocument/formatting",
    {
      textDocument: { uri: toUri(path) },
      options: { tabSize, insertSpaces },
    },
  )) ?? [];
}

export async function searchSymbols({ pool }: LspSession, query: string) {
  const replies = await Promise.allSettled(
    pool.running().map(async (server) => {
      await server.ready;
      return server.rpc.request<unknown>("workspace/symbol", { query });
    }),
  );
  const answered = replies.flatMap((reply) =>
    reply.status === "fulfilled" ? [parseWorkspaceSymbols(reply.value)] : [],
  );
  return answered.length ? firstSymbols(answered) : undefined;
}
