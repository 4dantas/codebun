import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  textLimits,
  type TextMatch,
  type SearchBackend,
  type TextOptions,
  RejectedPatternError,
} from "./search-match";
import { createSearchEngines } from "./search-engines";
export { searchSessions } from "./session-search";
export { textLimits, type TextOptions, isCaseSensitiveSearch, queryPattern } from "./search-match";
const parallelRoots = 4;

let activeSearch: AbortController | undefined;

const engines = createSearchEngines((argv, cwd, capturesErrors) =>
  Bun.spawn(argv, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: capturesErrors ? "pipe" : "ignore",
  }),
);

export async function searchText(
  roots: string | string[],
  query: unknown,
  {
    regex,
    matchCase,
    only = ["rg", "git", "walk"],
  }: TextOptions & { only?: SearchBackend[] } = {},
): Promise<TextMatch[]> {
  const options = { regex: regex === true, matchCase: matchCase === true };
  activeSearch?.abort();
  const trimmedQuery = typeof query === "string" ? query.trim() : "";
  if (!isSearchableText(trimmedQuery)) return [];
  const { signal } = (activeSearch = new AbortController());
  const readRoot = (root: string) =>
    searchRoot(root, trimmedQuery, { signal, options, only });
  if (typeof roots === "string") return readRoot(roots);
  return searchManyRoots(roots, readRoot, signal);
}

function isSearchableText(trimmedQuery: string) {
  const { length } = trimmedQuery;
  return length >= textLimits.minQueryLength && length <= textLimits.maxQueryLength &&
    !/[\0\r\n]/.test(trimmedQuery);
}

async function searchManyRoots(
  roots: string[],
  readRoot: (root: string) => Promise<TextMatch[]>,
  signal: AbortSignal,
) {
  const matches = new Map<string, TextMatch>();
  for (
    let i = 0;
    i < roots.length && matches.size < textLimits.maxResults;
    i += parallelRoots
  ) {
    signal.throwIfAborted();
    const group = roots.slice(i, i + parallelRoots);
    const lists = await Promise.all(group.map((root) => readRoot(root).catch(skipFailedRoot)));
    signal.throwIfAborted();
    addRootMatches(matches, group, lists);
  }
  return [...matches.values()];
}

function skipFailedRoot(error: unknown): TextMatch[] {
  if (error instanceof RejectedPatternError) throw error;
  return [];
}

function addRootMatches(matches: Map<string, TextMatch>, roots: string[], lists: TextMatch[][]) {
  for (const [index, list] of lists.entries()) {
    for (const match of list) {
      const path = join(roots[index]!, match.path);
      matches.set(path + "\0" + match.line, { ...match, path });
      if (matches.size === textLimits.maxResults) return;
    }
  }
}

interface RootSearch {
  signal: AbortSignal;
  options: TextOptions;
  only: SearchBackend[];
}

async function searchRoot(root: string, query: string, { signal, options, only }: RootSearch) {
  await readdir(root);
  for (const engine of only) {
    if (options.regex && engine === "git") continue;
    signal.throwIfAborted();
    const rootMatches = await engines[engine](
      root,
      query,
      signal,
      options,
    ).catch((error) => {
      if (error instanceof RejectedPatternError) throw error;
      return undefined;
    });
    if (rootMatches) return rootMatches;
  }
  throw new Error(
    "Could not search this project. Check folder access and retry.",
  );
}
