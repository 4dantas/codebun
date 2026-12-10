import { basename, join } from "node:path";
import {
  fileSearchResultLimit,
  rankFileSearchPath,
} from "../../../../src/adapters/workspace/composer-content";

interface MentionRoot {
  path: string;
  name: string;
  entries: readonly string[];
}

interface MentionMatch {
  path: string;
  rank: number;
  length: number;
}

function rankMentionPath(path: string, query: string) {
  if (
    path === query ||
    (query && !query.includes("/") && basename(path) === query)
  )
    return 0;
  const rank = rankFileSearchPath(path, query);
  return rank === undefined ? Infinity : rank + 1;
}

function matchRootPaths(
  root: MentionRoot,
  query: string,
  isScoped: boolean,
): MentionMatch[] {
  const matches: MentionMatch[] = [];
  const rootName = basename(root.path).toLowerCase();
  const rootPath = join(root.path, "/");
  const prefixes = [
    `${root.name.toLowerCase()}/`,
    `${rootName}/`,
    rootPath.toLowerCase(),
  ];
  const prefix = isScoped
    ? undefined
    : prefixes.find((prefix) => query.startsWith(prefix));
  const relativeQuery =
    prefix === undefined ? undefined : query.slice(prefix.length);
  if (!isScoped) {
    const rank = query
      ? Math.min(...prefixes.map((path) => rankMentionPath(path, query)))
      : 0;
    if (rank !== Infinity)
      matches.push({ path: rootPath, rank, length: root.name.length });
  }
  for (const entry of root.entries) {
    const name = entry.toLowerCase();
    const rank = Math.min(
      query.startsWith("/") ? Infinity : rankMentionPath(name, query),
      relativeQuery === undefined
        ? Infinity
        : rankMentionPath(name, relativeQuery),
    );
    if (rank !== Infinity) {
      matches.push({
        path: isScoped ? entry : join(root.path, entry),
        rank,
        length: entry.length,
      });
    }
  }
  return matches;
}

export function searchWorkspaceMentions(
  roots: readonly MentionRoot[],
  query: string,
  isScoped: boolean,
) {
  const typed = query.trim().toLowerCase().replace(/^\.\//, "");
  const matches = roots.flatMap((root) =>
    matchRootPaths(root, typed, isScoped),
  );
  matches.sort(
    (first, second) => first.rank - second.rank || first.length - second.length,
  );
  const paths = new Set<string>();
  for (const match of matches) {
    paths.add(match.path);
    if (paths.size === fileSearchResultLimit) break;
  }
  return [...paths];
}
