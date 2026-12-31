import type { CommandResult } from "../../contracts/protocol";

export const textLimits = {
  minQueryLength: 2,
  maxQueryLength: 200,
  maxResults: 100,
  maxResultsPerFile: 5,
  maxLineLength: 200,
  maxFileBytes: 1_000_000,
  timeoutMs: 2000,
};

export const contextBeforeMatch = 40;

export type TextMatch = CommandResult<"searchText">[number];

export type SearchBackend = "rg" | "git" | "walk";

export type TextOptions = {
  regex?: boolean;
  matchCase?: boolean;
};

export const isCaseSensitiveSearch = (
  query: string,
  { regex, matchCase }: TextOptions = {},
) =>
  matchCase === true ||
  /\p{Lu}/u.test(regex ? query.replace(/\\[pP]\{[^}]*\}|\\./g, "") : query);

export function queryPattern(
  query: string,
  options: TextOptions = {},
  global = false,
) {
  const source = options.regex
    ? query
    : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    source,
    `${global ? "g" : ""}${isCaseSensitiveSearch(query, options) ? "" : "i"}u`,
  );
}

export class RejectedPatternError extends Error {}

export type MatchLocator = (text: string) => { at: number; length: number };

export function createMatchLocator(query: string, options: TextOptions): MatchLocator {
  let pattern: RegExp | undefined;
  try {
    pattern = queryPattern(query, options);
  } catch {}
  return (text) => {
    const hit = pattern?.exec(text);
    return { at: hit?.index ?? -1, length: hit?.[0].length ?? 0 };
  };
}

export function toTextMatch(
  { path, line, text }: { path: string; line: number; text: string },
  locateMatch: MatchLocator,
): TextMatch {
  const { at: matchOffset, length } = locateMatch(text);
  const sliceStart =
    matchOffset + length <= textLimits.maxLineLength
      ? 0
      : Math.max(0, matchOffset - contextBeforeMatch);
  return {
    path,
    line,
    column: matchOffset < 0 ? undefined : matchOffset + 1,
    text: text.slice(sliceStart, sliceStart + textLimits.maxLineLength).trim(),
  };
}
