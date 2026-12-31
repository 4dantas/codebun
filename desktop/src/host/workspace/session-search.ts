import type { Store } from "../../../../src/adapters/storage/store";
import type { CommandResult } from "../../contracts/protocol";
import { textLimits, contextBeforeMatch } from "./search-match";

export const excerptAfterMatch = 120;

export const maxSessionResults = 20;

export const excerpt = (text: string, matchOffset: number) =>
  text
    .slice(
      Math.max(0, matchOffset - contextBeforeMatch),
      matchOffset + excerptAfterMatch,
    )
    .replace(/\s+/g, " ")
    .trim();

export function searchSessions(
  store: Store,
  workspaceIds: string | string[],
  query: unknown,
  offset = 0,
): CommandResult<"searchSessions"> {
  const trimmedQuery =
    typeof query === "string" ? query.trim().toLowerCase() : "";
  if (
    trimmedQuery.length < textLimits.minQueryLength ||
    trimmedQuery.length > textLimits.maxQueryLength ||
    !Number.isSafeInteger(offset) || offset < 0
  )
    return { results: [], total: 0 };
  const titles: CommandResult<"searchSessions">["results"] = [];
  const messages: typeof titles = [];
  let total = 0;
  for (const conversation of store.searchConversations(workspaceIds, trimmedQuery)) {
    const inTitle = conversation.title.toLowerCase().includes(trimmedQuery);
    if (!inTitle && conversation.text === null) continue;
    total++;
    const matches = inTitle ? titles : messages;
    if (matches.length >= offset + maxSessionResults) continue;
    const snippet = conversation.text === null
      ? undefined
      : excerpt(conversation.text, conversation.text.toLowerCase().indexOf(trimmedQuery));
    matches.push({
      id: conversation.id,
      title: conversation.title,
      snippet,
      at: conversation.createdAt,
    });
  }
  return {
    results: titles.concat(messages).slice(offset, offset + maxSessionResults),
    total,
  };
}
