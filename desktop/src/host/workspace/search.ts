import { decodeFileText } from "../../../../src/adapters/workspace/text-format";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Store } from "../../../../src/adapters/storage/store";
import { workspaceFiles } from "../../../../src/adapters/workspace/composer-content";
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

const contextBeforeMatch = 40;
const excerptAfterMatch = 120;
const parallelRoots = 4;
const maxSessionResults = 20;

type TextMatch = CommandResult<"searchText">[number];
type SearchBackend = "rg" | "git" | "walk";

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

class RejectedPatternError extends Error {}

type MatchLocator = (text: string) => { at: number; length: number };

function createMatchLocator(query: string, options: TextOptions): MatchLocator {
  let pattern: RegExp | undefined;
  try {
    pattern = queryPattern(query, options);
  } catch {}
  return (text) => {
    const hit = pattern?.exec(text);
    return { at: hit?.index ?? -1, length: hit?.[0].length ?? 0 };
  };
}

function toTextMatch(
  path: string,
  line: number,
  text: string,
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

async function runSearchTool(
  argv: string[],
  cwd: string,
  locateMatch: MatchLocator,
  signal: AbortSignal,
  regex = false,
) {
  if (!Bun.which(argv[0]!)) return undefined;
  const child = Bun.spawn(argv, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: regex ? "pipe" : "ignore",
  });
  const errorOutput = regex
    ? new Response(child.stderr as ReadableStream).text().catch(() => "")
    : undefined;
  let wasStopped = false;
  const stop = () => {
    wasStopped = true;
    child.kill();
  };
  const timer = setTimeout(stop, textLimits.timeoutMs);
  signal.addEventListener("abort", stop);
  const matches: TextMatch[] = [];
  const decoder = new TextDecoder();
  let partialLine = "";
  const reader = child.stdout.getReader();
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      const lines = (
        partialLine + decoder.decode(chunk, { stream: true })
      ).split("\n");
      partialLine = lines.pop()!;
      for (const line of lines) {
        const matchFields = /^(?:\.\/)?([^\0]+)\0(\d+)[:\0](.*)$/.exec(line);
        if (matchFields)
          matches.push(
            toTextMatch(
              matchFields[1]!,
              Number(matchFields[2]),
              matchFields[3]!,
              locateMatch,
            ),
          );
        if (matches.length >= textLimits.maxResults) break;
      }
      if (
        matches.length >= textLimits.maxResults ||
        partialLine.length > textLimits.maxFileBytes
      )
        stop();
      if (wasStopped) break;
    }
  } catch {
    stop();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
  if (signal.aborted) throw new Error("Search cancelled");
  if (regex && !matches.length && !wasStopped && (await child.exited) === 2) {
    const message = (await errorOutput!).trim();
    if (/regex|not allowed|PCRE|size limit/i.test(message))
      throw new RejectedPatternError(message.slice(0, 600));
  }
  return matches.length || (!wasStopped && (await child.exited) <= 1)
    ? matches
    : undefined;
}

const engines: Record<
  SearchBackend,
  (
    root: string,
    query: string,
    signal: AbortSignal,
    options: TextOptions,
  ) => Promise<TextMatch[] | undefined>
> = {
  rg: (root, query, signal, options) =>
    runSearchTool(
      [
        "rg",
        "--null",
        "--line-number",
        "--no-heading",
        "--color",
        "never",
        ...(options.regex ? [] : ["--fixed-strings"]),
        options.matchCase ? "--case-sensitive" : "--smart-case",
        "--hidden",
        "--glob",
        "!.git",
        "--max-count",
        String(textLimits.maxResultsPerFile),
        "--max-filesize",
        String(textLimits.maxFileBytes),
        "--regexp",
        query,
        "--",
        "./",
      ],
      root,
      createMatchLocator(query, options),
      signal,
      options.regex,
    ),
  git: (root, query, signal, options) =>
    runSearchTool(
      [
        "git",
        "-c",
        "grep.fullName=false",
        "grep",
        "--null",
        "--line-number",
        "-I",
        "--no-color",
        "--fixed-strings",
        ...(isCaseSensitiveSearch(query, options) ? [] : ["--ignore-case"]),
        "--untracked",
        "--max-count",
        String(textLimits.maxResultsPerFile),
        "-e",
        query,
      ],
      root,
      createMatchLocator(query, options),
      signal,
    ),
  walk: async (root, query, signal, options) => {
    const matches: TextMatch[] = [];
    const deadline = Date.now() + textLimits.timeoutMs;
    let linePattern: RegExp;
    try {
      linePattern = queryPattern(query, options);
    } catch (error) {
      throw new RejectedPatternError((error as Error).message);
    }
    const locateMatch = createMatchLocator(query, options);
    for (const path of await workspaceFiles(root)) {
      if (signal.aborted) throw new Error("Search cancelled");
      if (Date.now() > deadline) {
        if (!matches.length) throw new Error("Search timed out");
        break;
      }
      if (matches.length >= textLimits.maxResults) break;
      const file = join(root, path);
      const size = await stat(file).then(
        (stats) => stats.size,
        () => Infinity,
      );
      if (size > textLimits.maxFileBytes) continue;
      const text = await readFile(file).then((bytes) => decodeFileText(bytes).text, () => "\0");
      if (text.includes("\0")) continue;
      let matchesInFile = 0;
      for (const [index, line] of text.split("\n").entries()) {
        if (!linePattern.test(line)) continue;
        matches.push(toTextMatch(path, index + 1, line, locateMatch));
        if (
          ++matchesInFile >= textLimits.maxResultsPerFile ||
          matches.length >= textLimits.maxResults
        )
          break;
      }
    }
    return matches;
  },
};

let activeSearch: AbortController | undefined;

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
  if (
    trimmedQuery.length < textLimits.minQueryLength ||
    trimmedQuery.length > textLimits.maxQueryLength ||
    /[\0\r\n]/.test(trimmedQuery)
  )
    return [];
  const { signal } = (activeSearch = new AbortController());
  const readRoot = (root: string) =>
    searchRoot(root, trimmedQuery, signal, options, only);
  if (typeof roots === "string") return readRoot(roots);
  const matches = new Map<string, TextMatch>();
  for (
    let i = 0;
    i < roots.length && matches.size < textLimits.maxResults;
    i += parallelRoots
  ) {
    signal.throwIfAborted();
    const group = roots.slice(i, i + parallelRoots);
    const lists = await Promise.all(
      group.map((root) =>
        readRoot(root).catch((error) => {
          if (error instanceof RejectedPatternError) throw error;
          return [];
        }),
      ),
    );
    signal.throwIfAborted();
    for (const [index, list] of lists.entries()) {
      for (const match of list) {
        const path = join(group[index]!, match.path);
        matches.set(path + "\0" + match.line, { ...match, path });
        if (matches.size === textLimits.maxResults)
          return [...matches.values()];
      }
    }
  }
  return [...matches.values()];
}

async function searchRoot(
  root: string,
  query: string,
  signal: AbortSignal,
  options: TextOptions,
  only: SearchBackend[],
) {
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

const excerpt = (text: string, matchOffset: number) =>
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
