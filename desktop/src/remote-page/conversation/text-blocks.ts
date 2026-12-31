import { collectContinuation, readListMarker, LIST_LINE } from "./list-markers";
import { readFence, collectCode } from "./code-fences";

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

export type CollectedBlock = { block: TextBlock; end: number };

const HEADING_LINE = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const TASK_ITEM = /^\[([ xX])\](?:[ \t]+|$)(.*)$/;
const UNESCAPED_PIPE = /(?<!\\)\|/;
const ESCAPED_PIPE = /\\\|/g;
const QUOTE_LINE = /^ {0,3}>[ \t]?(.*)$/;
const TABLE_SEPARATOR_CELL = /^:?-+:?$/;
const MAX_CONTAINER_DEPTH = 24;

function splitTableCells(line: string) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(UNESCAPED_PIPE)
    .map((cell) => cell.trim().replace(ESCAPED_PIPE, "|"));
}

function collectListItem(
  lines: string[],
  start: number,
  marker: NonNullable<ReturnType<typeof readListMarker>>,
  depth: number,
) {
  const task = TASK_ITEM.exec(marker.text);
  const itemLines = [task ? task[2]! : marker.text];
  const end = collectContinuation(lines, start, marker.contentIndent, itemLines);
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
  return startsTable(lines, index) ? collectTable(lines, index) : collectParagraph(lines, index);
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
