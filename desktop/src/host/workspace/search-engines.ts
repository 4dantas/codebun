import { decodeFileText } from "../../../../src/adapters/workspace/text-format";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { workspaceFiles } from "../../../../src/adapters/workspace/composer-content";
import {
  textLimits,
  type TextMatch,
  type SearchBackend,
  type TextOptions,
  isCaseSensitiveSearch,
  queryPattern,
  RejectedPatternError, type MatchLocator,
  createMatchLocator,
  toTextMatch,
} from "./search-match";
import { runSearchTool, type SpawnSearchTool } from "./search-process";

interface FileScan {
  linePattern: RegExp;
  locateMatch: MatchLocator;
  matches: TextMatch[];
}

async function walkSearch(
  root: string,
  query: string,
  signal: AbortSignal,
  options: TextOptions,
) {
  const scan: FileScan = {
    linePattern: compileLinePattern(query, options),
    locateMatch: createMatchLocator(query, options),
    matches: [],
  };
  const deadline = Date.now() + textLimits.timeoutMs;
  for (const path of await workspaceFiles(root)) {
    if (signal.aborted) throw new Error("Search cancelled");
    if (Date.now() > deadline) {
      if (!scan.matches.length) throw new Error("Search timed out");
      break;
    }
    if (scan.matches.length >= textLimits.maxResults) break;
    const text = await readSearchableText(join(root, path));
    if (text !== undefined) scanText(scan, path, text);
  }
  return scan.matches;
}

function compileLinePattern(query: string, options: TextOptions) {
  try {
    return queryPattern(query, options);
  } catch (error) {
    throw new RejectedPatternError((error as Error).message);
  }
}

async function readSearchableText(file: string) {
  const size = await stat(file).then(
    (stats) => stats.size,
    () => Infinity,
  );
  if (size > textLimits.maxFileBytes) return;
  const text = await readFile(file).then((bytes) => decodeFileText(bytes).text, () => "\0");
  return text.includes("\0") ? undefined : text;
}

function scanText({ linePattern, locateMatch, matches }: FileScan, path: string, text: string) {
  let matchesInFile = 0;
  for (const [index, line] of text.split("\n").entries()) {
    if (!linePattern.test(line)) continue;
    matches.push(toTextMatch({ path, line: index + 1, text: line }, locateMatch));
    if (
      ++matchesInFile >= textLimits.maxResultsPerFile ||
      matches.length >= textLimits.maxResults
    )
      break;
  }
}

export const createSearchEngines = (spawn: SpawnSearchTool): Record<
  SearchBackend,
  (
    root: string,
    query: string,
    signal: AbortSignal,
    options: TextOptions,
  ) => Promise<TextMatch[] | undefined>
> => ({
  rg: (root, query, signal, options) =>
    runSearchTool(
      spawn,
      { cwd: root, argv: [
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
      ] },
      { locateMatch: createMatchLocator(query, options), signal, regex: options.regex },
    ),
  git: (root, query, signal, options) =>
    runSearchTool(
      spawn,
      { cwd: root, argv: [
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
      ] },
      { locateMatch: createMatchLocator(query, options), signal },
    ),
  walk: walkSearch,
});
