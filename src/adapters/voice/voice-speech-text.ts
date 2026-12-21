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

const minimumClauseCharacters = 32;
const shortExchangeCharacters = 30;
const firstPhraseCharacters = 72;
const maximumCallPhraseCharacters = 140;

function* callPhraseEnds(text: string) {
  let previousEnd = 0;
  for (const pause of text.matchAll(/[.!?…]+["”’')]*|[,;:]/gu)) {
    const boundary = pause.index + pause[0].length;
    if (boundary < text.length && !/\s/.test(text[boundary]!)) continue;
    if (pause[0] === "." && /(?:^|\s)(?:sr|sra|dr|dra|prof|etc|\p{L})$/iu.test(text.slice(0, pause.index)))
      continue;
    if (boundary === text.length && /\d/.test(text[pause.index - 1] ?? "") && /^[.,:]$/.test(pause[0]))
      continue;
    if (/[,;:]/.test(pause[0]) && boundary - previousEnd < minimumClauseCharacters) continue;
    previousEnd = boundary;
    yield boundary;
  }
}

function firstSpokenPhrase(text: string) {
  if (text.length < firstPhraseCharacters) return "";
  const opening = text.slice(0, firstPhraseCharacters);
  const continuation = /\s+(?:e|mas|porque|quando|para|que|and|but|because|when|which|so)\s/iu;
  const pause = opening.slice(minimumClauseCharacters).search(continuation);
  const end = pause < 0 ? opening.lastIndexOf(" ") : minimumClauseCharacters + pause;
  return end >= minimumClauseCharacters ? opening.slice(0, end) : "";
}

export function readyToSpeak(text: string) {
  const markup = text.search(/`|\[|https?:\/\//);
  const plain = markup < 0 ? text : text.slice(0, markup);
  const end = [...callPhraseEnds(plain)].at(-1);
  return end ? plain.slice(0, end) : firstSpokenPhrase(plain);
}

export function callSpeechPieces(script: string) {
  if (script.length <= shortExchangeCharacters && /\p{L}/u.test(script)) return [script.trim()];
  const phrases: string[] = [];
  let offset = 0;
  for (const end of [...callPhraseEnds(script), script.length]) {
    const phrase = script.slice(offset, end).trim();
    offset = end;
    if (!/[^.!?…\s]/.test(phrase)) continue;
    if (phrase.length > maximumCallPhraseCharacters) phrases.push(...speechPieces(phrase));
    else phrases.push(phrase);
  }
  return phrases;
}
