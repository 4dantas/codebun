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
