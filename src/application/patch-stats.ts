interface PatchCount {
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

interface PatchScan extends PatchCount {
  isInHunk: boolean;
  hasFileHeader: boolean;
}

export function patchStats(patch?: string): PatchCount {
  const scan: PatchScan = {
    filesChanged: 0,
    linesAdded: 0,
    linesRemoved: 0,
    isInHunk: false,
    hasFileHeader: false,
  };
  const lines = patch?.trim() ? patch.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  for (const [index, line] of lines.entries())
    if (!scanHeader(scan, line, lines[index + 1]) && scan.isInHunk) countChange(scan, line);
  const { filesChanged, linesAdded, linesRemoved } = scan;
  return { filesChanged, linesAdded, linesRemoved };
}

const isGitFileHeader = (line: string) =>
  /^diff --git a\/.+ b\/.+$/.test(line) || /^diff --(?:cc|combined) .+$/.test(line);

function scanHeader(scan: PatchScan, line: string, nextLine: string | undefined): boolean {
  if (isGitFileHeader(line)) {
    scan.filesChanged++;
    scan.hasFileHeader = true;
    scan.isInHunk = false;
    return true;
  }
  if (line.startsWith("--- ") && nextLine?.startsWith("+++ ")) {
    if (!scan.hasFileHeader) scan.filesChanged++;
    scan.hasFileHeader = false;
    scan.isInHunk = false;
    return true;
  }
  if (!/^@@+ -\d+/.test(line)) return false;
  scan.filesChanged ||= 1;
  scan.isInHunk = true;
  return true;
}

function countChange(scan: PatchScan, line: string) {
  if (line.startsWith("+") && !line.startsWith("+++ ")) scan.linesAdded++;
  else if (line.startsWith("-") && !line.startsWith("--- ")) scan.linesRemoved++;
}
