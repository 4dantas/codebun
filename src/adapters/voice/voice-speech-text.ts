import { t } from "../../i18n/core";

export function speakable(markdown: string, limit = 900, sentences = Infinity) {
  const text = markdown
    .replace(/```[\s\S]*?(```|$)/g, `\n${t("voice.codeOmitted")}\n`)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[`*_~|#]+/g, " ")
    .replace(/([^\s.!?:;,])[ \t]*\n+/g, "$1. ")
    .replace(/\s+/g, " ")
    .replace(/^[-\s]+/, "")
    .trim();
  let spokenText = "";
  let sentenceCount = 0;
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (
      spokenText &&
      (sentenceCount >= sentences ||
        spokenText.length + 1 + sentence.length > limit)
    )
      break;
    spokenText = spokenText ? `${spokenText} ${sentence}` : sentence;
    sentenceCount++;
  }
  return spokenText;
}

export function speechPieces(text: string) {
  text = text.trim();
  if (!/[^.!?\s]/.test(text)) return [];
  const prefix = text.slice(0, 61);
  const pause = [...prefix.matchAll(/[.!?,]+["”’')\]]*(?=\s|$)/g)]
    .map((match) => match.index + match[0].length)
    .find((end) => end >= 25 && end <= 60);
  const first =
    pause ?? (text.length <= 60 ? text.length : prefix.search(/\s\S*$/));
  const end = first > 0 ? first : text.match(/^.{1,60}/su)![0].length;
  const pieces = [text.slice(0, end)];
  for (const sentence of text.slice(end).match(/[^.!?]+[.!?]*\s*/g) ?? []) {
    const lastPiece = pieces.at(-1)!;
    if (pieces.length > 1 && lastPiece.length + sentence.length <= 200)
      pieces[pieces.length - 1] = lastPiece + sentence;
    else pieces.push(sentence);
  }
  return pieces.map((piece) => piece.trim()).filter(Boolean);
}
