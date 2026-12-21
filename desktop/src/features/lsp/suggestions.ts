import type { Rpc } from "./client";
import type { CompletionItem, Position } from "./shared";

const suggestionPreviewCount = 6;
const suggestionBudgetMs = 180;

interface SuggestionSource {
  rpc: Rpc;
  texts: Map<string, string>;
}

function matchingSuggestions(items: CompletionItem[], prefix: string) {
  const matches = items.filter((entry) =>
    (entry.filterText ?? entry.label).toLowerCase().startsWith(prefix));
  return matches.sort((first, second) =>
    (first.sortText ?? first.label).localeCompare(second.sortText ?? second.label)
  ).slice(0, suggestionPreviewCount);
}

export async function resolveSuggestions(server: SuggestionSource, position: Position, items: CompletionItem[]) {
  const { path, line, character } = position;
  const beforeCursor = server.texts.get(path)?.split(/\r\n?|\n/)[line]?.slice(0, character);
  const prefix = beforeCursor?.match(/[\p{L}\p{N}_$]+$/u)?.[0]?.toLowerCase() ?? "";
  const candidates = matchingSuggestions(items, prefix);
  const lookups = candidates.map(async (entry) => {
    const resolved = await server.rpc.request<CompletionItem | null>("completionItem/resolve", entry, path);
    if (resolved) Object.assign(entry, resolved);
  });
  const timeout = setTimeout(() => server.rpc.cancelQueries(path, "completionItem/resolve"), suggestionBudgetMs);
  try {
    await Promise.allSettled(lookups);
  } finally {
    clearTimeout(timeout);
  }
}
