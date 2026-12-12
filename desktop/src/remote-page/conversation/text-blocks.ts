export type TextBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: string[] }
  | { kind: "quote"; text: string }
  | { kind: "table"; header: string[]; rows: string[][] };

const HEADING_LINE = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
const ORDERED_LIST_LINE = /^\s*(\d+)[.)]\s/;
const INDENTED_LINE = /^\s+\S/;
const UNESCAPED_PIPE = /(?<!\\)\|/;
const ESCAPED_PIPE = /\\\|/g;
const QUOTE_LINE = /^\s{0,3}>\s?(.*)$/;
const TABLE_SEPARATOR_LINE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const isTableRow = (line: string) => UNESCAPED_PIPE.test(line);

function splitTableCells(line: string) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(UNESCAPED_PIPE)
    .map((cell) => cell.trim().replace(ESCAPED_PIPE, "|"));
}

function startsBlockMarker(line: string) {
  return HEADING_LINE.test(line) || LIST_LINE.test(line) || QUOTE_LINE.test(line);
}

function collectList(lines: string[], start: number) {
  const ordered = ORDERED_LIST_LINE.test(lines[start]!);
  const items: string[] = [];
  let end = start;
  while (end < lines.length) {
    const line = lines[end]!;
    const item = LIST_LINE.exec(line);
    if (item && ORDERED_LIST_LINE.test(line) === ordered) items.push(item[1]!);
    else if (!item && items.length && INDENTED_LINE.test(line) && !startsBlockMarker(line))
      items[items.length - 1] += `\n${line.trim()}`;
    else break;
    end += 1;
  }
  const firstNumber = ORDERED_LIST_LINE.exec(lines[start]!)?.[1];
  return {
    block: { kind: "list", ordered, start: firstNumber ? Number(firstNumber) : 1, items } as const,
    lineCount: end - start,
  };
}

function collectWhile(lines: string[], start: number, matches: (line: string) => boolean) {
  let end = start;
  while (end < lines.length && matches(lines[end]!)) end += 1;
  return lines.slice(start, end);
}

function startsTable(lines: string[], index: number) {
  return (
    isTableRow(lines[index]!) &&
    index + 1 < lines.length &&
    TABLE_SEPARATOR_LINE.test(lines[index + 1]!) &&
    splitTableCells(lines[index + 1]!).length === splitTableCells(lines[index]!).length
  );
}

function startsSpecialBlock(lines: string[], index: number) {
  const line = lines[index]!;
  return startsBlockMarker(line) || startsTable(lines, index);
}

export function parseTextBlocks(source: string): TextBlock[] {
  const lines = source.split(/\r?\n/);
  const blocks: TextBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const heading = HEADING_LINE.exec(line);
    if (!line.trim()) {
      index += 1;
    } else if (heading) {
      blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]! });
      index += 1;
    } else if (startsTable(lines, index)) {
      const rowLines = collectWhile(
        lines,
        index + 2,
        (candidate) => isTableRow(candidate) && !startsBlockMarker(candidate),
      );
      blocks.push({
        kind: "table",
        header: splitTableCells(line),
        rows: rowLines.map(splitTableCells),
      });
      index += 2 + rowLines.length;
    } else if (QUOTE_LINE.test(line)) {
      const quoteLines = collectWhile(lines, index, (candidate) => QUOTE_LINE.test(candidate));
      blocks.push({
        kind: "quote",
        text: quoteLines.map((quoteLine) => QUOTE_LINE.exec(quoteLine)![1]!).join("\n"),
      });
      index += quoteLines.length;
    } else if (LIST_LINE.test(line)) {
      const list = collectList(lines, index);
      blocks.push(list.block);
      index += list.lineCount;
    } else {
      const paragraphLines = [line];
      let next = index + 1;
      while (next < lines.length && lines[next]!.trim() && !startsSpecialBlock(lines, next)) {
        paragraphLines.push(lines[next]!);
        next += 1;
      }
      blocks.push({ kind: "paragraph", text: paragraphLines.join("\n") });
      index = next;
    }
  }
  return blocks;
}
