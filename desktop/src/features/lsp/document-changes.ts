import type { Point } from "./shared";

const splitsCharacter = (text: string, offset: number) =>
  offset > 0 && offset < text.length &&
  ((text[offset - 1] === "\r" && text[offset] === "\n") ||
    /[\uDC00-\uDFFF]/.test(text[offset]));

function positionAt(text: string, offset: number): Point {
  let line = 0;
  let lineStart = 0;
  for (let index = 0; index < offset; index++) {
    if (text[index] !== "\n" && text[index] !== "\r") continue;
    if (text[index] === "\r" && text[index + 1] === "\n") index++;
    line++;
    lineStart = index + 1;
  }
  return { line, character: offset - lineStart };
}

export function documentChange(previous: string, current: string) {
  let start = 0;
  const limit = Math.min(previous.length, current.length);
  while (start < limit && previous[start] === current[start]) start++;
  while (splitsCharacter(previous, start) || splitsCharacter(current, start)) start--;
  let end = previous.length;
  let replacementEnd = current.length;
  while (end > start && replacementEnd > start && previous[end - 1] === current[replacementEnd - 1]) {
    end--;
    replacementEnd--;
  }
  while (splitsCharacter(previous, end) || splitsCharacter(current, replacementEnd)) {
    end++;
    replacementEnd++;
  }
  return {
    range: { start: positionAt(previous, start), end: positionAt(previous, end) },
    text: current.slice(start, replacementEnd),
  };
}
