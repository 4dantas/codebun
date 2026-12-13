type ListItem = { checked?: boolean; blocks: TextBlock[] };

export type CodeBlock = {
  kind: "code";
  code: string;
  language: string;
  closed: boolean;
};
export type TableBlock = { kind: "table"; header: string[]; rows: string[][] };

export type TextBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "quote"; blocks: TextBlock[] }
  | CodeBlock
  | TableBlock;

type CollectedBlock = { block: TextBlock; end: number };

const HEADING_LINE = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const LIST_LINE = /^( *)([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;
const TASK_ITEM = /^\[([ xX])\](?:[ \t]+|$)(.*)$/;
const UNESCAPED_PIPE = /(?<!\\)\|/;
const ESCAPED_PIPE = /\\\|/g;
const QUOTE_LINE = /^ {0,3}>[ \t]?(.*)$/;
const FENCE_LINE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const TABLE_SEPARATOR_CELL = /^:?-+:?$/;
const MAX_CONTAINER_DEPTH = 24;

function readFence(line: string) {
  const fence = FENCE_LINE.exec(line);
  if (!fence) return undefined;
  const [, indent = "", marker = "", info = ""] = fence;
  if (marker.startsWith("`") && info.includes("`")) return undefined;
  return { indent: indent.length, marker, info: info.trim() };
}

function collectCode(
  lines: string[],
  start: number,
  opening: NonNullable<ReturnType<typeof readFence>>,
): CollectedBlock {
  const codeLines: string[] = [];
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end]!;
    const closing = readFence(line);
    if (
      closing &&
      !closing.info &&
      closing.marker[0] === opening.marker[0] &&
      closing.marker.length >= opening.marker.length
    ) {
      return {
        block: {
          kind: "code",
          code: codeLines.join("\n"),
          language: opening.info,
          closed: true,
        },
        end: end + 1,
      };
    }
    const indent = Math.min(opening.indent, /^ */.exec(line)![0].length);
    codeLines.push(line.slice(indent));
    end += 1;
  }
  return {
    block: {
      kind: "code",
      code: codeLines.join("\n"),
      language: opening.info,
      closed: false,
    },
    end,
  };
}

function splitTableCells(line: string) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(UNESCAPED_PIPE)
    .map((cell) => cell.trim().replace(ESCAPED_PIPE, "|"));
}

const TAB_INDENT = 4;

function expandIndent(line: string) {
  return line.replace(/^[ \t]+/, (prefix) => prefix.replaceAll("\t", " ".repeat(TAB_INDENT)));
}

function readListMarker(line: string) {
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

function collectListItem(
  lines: string[],
  start: number,
  marker: NonNullable<ReturnType<typeof readListMarker>>,
  depth: number,
) {
  const task = TASK_ITEM.exec(marker.text);
  const itemLines = [task ? task[2]! : marker.text];
  let end = start + 1;
  while (end < lines.length) {
    const line = expandIndent(lines[end]!);
    if (!line.trim()) {
      let next = end + 1;
      while (next < lines.length && !lines[next]!.trim()) next += 1;
      if (
        next < lines.length &&
        /^ */.exec(expandIndent(lines[next]!))![0].length < marker.contentIndent
      )
        break;
      while (end < next) {
        itemLines.push(lines[end]!.slice(marker.contentIndent));
        end += 1;
      }
    } else {
      if (/^ */.exec(line)![0].length < marker.contentIndent) break;
      itemLines.push(line.slice(marker.contentIndent));
      end += 1;
    }
  }
  const blocks = parseLines(itemLines, depth + 1);
  return {
    item: task ? { checked: task[1] !== " ", blocks } : { blocks },
    end,
  };
}

function collectList(
  lines: string[],
  start: number,
  first: NonNullable<ReturnType<typeof readListMarker>>,
  depth: number,
): CollectedBlock {
  const ordered = !Number.isNaN(first.number);
  const items: ListItem[] = [];
  let end = start;
  while (end < lines.length) {
    const marker = readListMarker(lines[end]!);
    if (
      !marker ||
      marker.indent !== first.indent ||
      !Number.isNaN(marker.number) !== ordered
    )
      break;
    const collected = collectListItem(lines, end, marker, depth);
    items.push(collected.item);
    end = collected.end;
  }
  return {
    block: { kind: "list", ordered, start: ordered ? first.number : 1, items },
    end,
  };
}

function collectQuote(
  lines: string[],
  start: number,
  depth: number,
): CollectedBlock {
  const quotedLines: string[] = [];
  let end = start;
  while (end < lines.length) {
    const quoted = QUOTE_LINE.exec(lines[end]!);
    if (!quoted) break;
    quotedLines.push(quoted[1]!);
    end += 1;
  }
  return {
    block: { kind: "quote", blocks: parseLines(quotedLines, depth + 1) },
    end,
  };
}

function startsBlockMarker(line: string) {
  return (
    HEADING_LINE.test(line) ||
    LIST_LINE.test(line) ||
    QUOTE_LINE.test(line) ||
    !!readFence(line)
  );
}

function startsTable(lines: string[], index: number) {
  if (!UNESCAPED_PIPE.test(lines[index]!) || index + 1 === lines.length)
    return false;
  const separator = splitTableCells(lines[index + 1]!);
  return (
    separator.length === splitTableCells(lines[index]!).length &&
    separator.every((cell) => TABLE_SEPARATOR_CELL.test(cell))
  );
}

function collectTable(lines: string[], start: number): CollectedBlock {
  const header = splitTableCells(lines[start]!);
  const rows: string[][] = [];
  let end = start + 2;
  while (
    end < lines.length &&
    UNESCAPED_PIPE.test(lines[end]!) &&
    !startsBlockMarker(lines[end]!)
  ) {
    rows.push(splitTableCells(lines[end]!));
    end += 1;
  }
  return { block: { kind: "table", header, rows }, end };
}

function collectParagraph(lines: string[], start: number): CollectedBlock {
  let end = start + 1;
  while (
    end < lines.length &&
    lines[end]!.trim() &&
    !startsBlockMarker(lines[end]!) &&
    !startsTable(lines, end)
  )
    end += 1;
  return {
    block: { kind: "paragraph", text: lines.slice(start, end).join("\n") },
    end,
  };
}

function collectBlock(
  lines: string[],
  index: number,
  depth: number,
): CollectedBlock {
  const line = lines[index]!;
  const heading = HEADING_LINE.exec(line);
  if (heading)
    return {
      block: { kind: "heading", level: heading[1]!.length, text: heading[2]! },
      end: index + 1,
    };
  const fence = readFence(line);
  if (fence) return collectCode(lines, index, fence);
  if (QUOTE_LINE.test(line)) return collectQuote(lines, index, depth);
  const list = readListMarker(line);
  if (list) return collectList(lines, index, list, depth);
  if (startsTable(lines, index)) return collectTable(lines, index);
  return collectParagraph(lines, index);
}

function parseLines(lines: string[], depth: number): TextBlock[] {
  if (depth === MAX_CONTAINER_DEPTH)
    return [{ kind: "paragraph", text: lines.join("\n") }];
  const blocks: TextBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    if (!lines[index]!.trim()) {
      index += 1;
      continue;
    }
    const { block, end } = collectBlock(lines, index, depth);
    blocks.push(block);
    index = end;
  }
  return blocks;
}

export function parseTextBlocks(source: string): TextBlock[] {
  return parseLines(source.split(/\r?\n/), 0);
}
