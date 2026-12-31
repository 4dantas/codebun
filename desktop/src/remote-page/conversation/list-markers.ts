export const LIST_LINE = /^( *)([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;

const TAB_INDENT = 4;

function expandIndent(line: string) {
  return line.replace(/^[ \t]+/, (prefix) => prefix.replaceAll("\t", " ".repeat(TAB_INDENT)));
}

export function readListMarker(line: string) {
  const match = LIST_LINE.exec(expandIndent(line));
  if (!match) return undefined;
  const [, indent = "", marker = "", padding = "", text = ""] = match;
  return {
    indent: indent.length,
    contentIndent: indent.length + marker.length + padding.length,
    number: Number.parseInt(marker, 10),
    text,
  };
}

function nextListContent(lines: string[], end: number, contentIndent: number) {
  let next = end + 1;
  while (next < lines.length && !lines[next]!.trim()) next += 1;
  if (next < lines.length && /^ */.exec(expandIndent(lines[next]!))![0].length < contentIndent) return;
  return next;
}

export function collectContinuation(lines: string[], start: number, contentIndent: number, itemLines: string[]) {
  let end = start + 1;
  while (end < lines.length) {
    const line = expandIndent(lines[end]!);
    if (!line.trim()) {
      const next = nextListContent(lines, end, contentIndent);
      if (next === undefined) break;
      for (; end < next; end += 1) itemLines.push(lines[end]!.slice(contentIndent));
    } else {
      if (/^ */.exec(line)![0].length < contentIndent) break;
      itemLines.push(line.slice(contentIndent));
      end += 1;
    }
  }
  return end;
}
