export interface SpeechPreview {
  text: string;
  tokens?: string[];
  timestamps?: number[];
}

interface PreviewWord {
  text: string;
  start: number;
}

interface PreviewWindow {
  start: number;
  end: number;
}

const revisionSeconds = 2;
const timestampToleranceSeconds = 0.4;

function wordOffsets({ tokens, timestamps, text }: SpeechPreview) {
  if (!Array.isArray(tokens) || !Array.isArray(timestamps)) return;
  if (
    tokens.length !== timestamps.length ||
    !timestamps.every(Number.isFinite) ||
    tokens.join("").trim() !== text
  )
    return;
  return timestamps.filter((_, index) => !index || /^\s/.test(tokens[index]!));
}

function previewWords(speech: SpeechPreview, window: PreviewWindow) {
  const words = speech.text.split(" ");
  const offsets = wordOffsets(speech);
  const duration = window.end - window.start;
  return words.map((text, index) => ({
    text,
    start:
      window.start +
      (offsets?.length === words.length
        ? offsets[index]!
        : (duration * index) / words.length),
  }));
}

function wordKey(text: string) {
  return text.toLowerCase().replace(/\p{P}/gu, "");
}

function findRevisionBoundary(
  previous: PreviewWord[],
  incoming: PreviewWord[],
  target: number,
) {
  let bestDistance = revisionSeconds;
  let boundary = {
    keep: previous.findLastIndex((word) => word.start < target) + 1,
    skip: incoming.findLastIndex((word) => word.start < target) + 1,
  };
  for (let keep = previous.length - 1; keep >= 0; keep--) {
    const word = previous[keep]!;
    if (word.start < target - bestDistance) break;
    const key = wordKey(word.text);
    if (!key) continue;
    for (const [skip, candidate] of incoming.entries()) {
      const drift = Math.abs(candidate.start - word.start);
      const score = Math.abs(word.start - target) + drift;
      if (
        drift > timestampToleranceSeconds ||
        score >= bestDistance ||
        wordKey(candidate.text) !== key
      )
        continue;
      bestDistance = score;
      boundary = { keep, skip };
    }
  }
  return boundary;
}

export class DictationPreview {
  private words: PreviewWord[] = [];
  private previousEnd = 0;
  private text = "";

  private revisionBoundary(incoming: PreviewWord[], start: number) {
    if (start >= this.previousEnd) return { keep: this.words.length, skip: 0 };
    const target = Math.max(start, this.previousEnd - revisionSeconds);
    if (!target) return { keep: 0, skip: 0 };
    return findRevisionBoundary(this.words, incoming, target);
  }

  revise(speech: SpeechPreview, window: PreviewWindow) {
    if (!speech.text) return;
    const incoming = previewWords(speech, window);
    const { keep, skip } = this.revisionBoundary(incoming, window.start);
    if (skip === incoming.length) return;
    this.words.splice(keep, this.words.length - keep, ...incoming.slice(skip));
    this.previousEnd = window.end;
    const text = this.words.map((word) => word.text).join(" ");
    if (text === this.text) return;
    this.text = text;
    return text;
  }
}
