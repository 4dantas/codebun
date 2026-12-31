import type { CollectedBlock } from "./text-blocks";

const FENCE_LINE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;

export function readFence(line: string) {
  const fence = FENCE_LINE.exec(line);
  if (!fence) return undefined;
  const [, indent = "", marker = "", info = ""] = fence;
  if (marker.startsWith("`") && info.includes("`")) return undefined;
  return { indent: indent.length, marker, info: info.trim() };
}

export function collectCode(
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
