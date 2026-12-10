export interface ChatFileLink {
  path: string;
  line?: number;
  column?: number;
  directory?: string;
}

const controlCharacters = /[\u0000-\u001f\u007f]/;
const windowsDrivePrefix = /^[a-z]:[\\/]/i;
const urlScheme = /^[a-z][a-z\d+.-]*:/i;
export const absoluteFilePath = (path: string) =>
  path.startsWith("/") || windowsDrivePrefix.test(path);

export function filePath(path: string): string | undefined {
  if (
    !path ||
    path !== path.trim() ||
    controlCharacters.test(path) ||
    /[<>"|?*]/.test(path)
  )
    return;
  if (
    /^[\\/]{2}|^\\|^~|^#/.test(path) ||
    (urlScheme.test(path) && !windowsDrivePrefix.test(path))
  )
    return;
  if (path.includes(":") && !windowsDrivePrefix.test(path)) return;
  if (windowsDrivePrefix.test(path) && path.slice(2).includes(":")) return;
  if (["", ".", ".."].includes(path.replace(/[\\/]+$/, ""))) return;
  if (!absoluteFilePath(path) && !/[\\/]/.test(path) && !/\.[^ .]+$/.test(path))
    return;
  return path;
}

function stripLocalFileScheme(href: string): string | undefined {
  if (!/^file:/i.test(href)) return href;
  const match = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(href);
  if (!match) return undefined;
  let path = match[1]!;
  if (/^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1);
  return path;
}

function isPositiveFilePosition(position: number) {
  return Number.isSafeInteger(position) && position >= 1;
}

export function parseFileLink(href: string): ChatFileLink | undefined {
  if (!href || href.length > 8192 || controlCharacters.test(href)) return;
  const pathWithLocation = stripLocalFileScheme(href);
  if (pathWithLocation === undefined) return;
  let encodedPath = pathWithLocation;
  let line: number | undefined;
  let column: number | undefined;
  const locationSuffix =
    /(?::(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?|#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?)$/i.exec(
      encodedPath,
    );
  if (locationSuffix) {
    line = Number(locationSuffix[1] ?? locationSuffix[3]);
    const columnDigits = locationSuffix[2] ?? locationSuffix[4];
    column = columnDigits ? Number(columnDigits) : undefined;
    if (
      !isPositiveFilePosition(line) ||
      (column !== undefined && !isPositiveFilePosition(column))
    )
      return;
    encodedPath = encodedPath.slice(0, locationSuffix.index);
  }
  if (/[?#]/.test(encodedPath)) return;
  try {
    encodedPath = decodeURIComponent(encodedPath);
  } catch {
    return;
  }
  const path = filePath(encodedPath);
  return path ? fileLinkWithLocation(path, line, column) : undefined;
}

function fileLinkWithLocation(
  path: string,
  line?: number,
  column?: number,
): ChatFileLink {
  return { path, ...(line ? { line } : {}), ...(column ? { column } : {}) };
}

const fileLinkFragmentPrefix = "#codebun-file=";
export const fileLinkHref = (link: ChatFileLink) =>
  fileLinkFragmentPrefix + encodeURIComponent(JSON.stringify(link));
export function fileLinkFromHref(href: string): ChatFileLink | undefined {
  if (!href.startsWith(fileLinkFragmentPrefix) || href.length > 32768) return;
  try {
    const decodedLink: unknown = JSON.parse(
      decodeURIComponent(href.slice(fileLinkFragmentPrefix.length)),
    );
    if (!decodedLink || typeof decodedLink !== "object") return;
    const { path, line, column } = decodedLink as ChatFileLink;
    if (typeof path !== "string" || !filePath(path)) return;
    if (line !== undefined && !isPositiveFilePosition(line)) return;
    if (column !== undefined && (!isPositiveFilePosition(column) || !line))
      return;
    return fileLinkWithLocation(path, line, column);
  } catch {
    return;
  }
}

export function locateFile(
  query: string,
  knownPaths: readonly string[],
): string | undefined {
  const relativePath = query.replace(/^(?:\.\/)+/, "");
  if (!relativePath) return undefined;
  const lowercasePath = relativePath.toLowerCase();
  const suffix = `/${relativePath}`;
  const lowercasePathSuffix = `/${lowercasePath}`;
  let caseInsensitiveExact: string | undefined;
  let exactSuffix: string | undefined;
  let caseInsensitiveSuffix: string | undefined;

  for (const path of knownPaths) {
    if (path === relativePath) return path;
    const lowerPath = path.toLowerCase();
    if (!caseInsensitiveExact && lowerPath === lowercasePath)
      caseInsensitiveExact = path;
    if (!exactSuffix && path.endsWith(suffix)) exactSuffix = path;
    if (!caseInsensitiveSuffix && lowerPath.endsWith(lowercasePathSuffix))
      caseInsensitiveSuffix = path;
  }

  return caseInsensitiveExact ?? exactSuffix ?? caseInsensitiveSuffix;
}

export function resolveFileLink(
  link: ChatFileLink,
  directory?: string,
): ChatFileLink | undefined {
  if (!filePath(link.path)) return;
  if (absoluteFilePath(link.path)) return link;
  if (
    !directory ||
    !absoluteFilePath(directory) ||
    controlCharacters.test(directory)
  )
    return;
  return {
    ...link,
    path: `${directory.replace(/[\\/]+$/, "")}/${link.path.replace(/^(\.\/)+/, "")}`,
  };
}
