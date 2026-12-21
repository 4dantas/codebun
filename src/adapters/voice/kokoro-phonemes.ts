interface Pronunciation {
  set_voice(language: string, variant: number): number;
  convert_to_phonemes(text: string, ipa: boolean): { ptr: number };
}

interface Phonemizer {
  eSpeakNGWorker: new () => Pronunciation;
  HEAPU8: Uint8Array;
  _free(address: number): void;
}

export function kokoroPhonemes(engine: Phonemizer) {
  const pronunciation = new engine.eSpeakNGWorker();
  const languageCodes: Record<string, string> = {
    pt: "pt-br",
    en: "en-us",
    es: "es",
    fr: "fr",
  };
  const maxSymbols = 480;

  function pronounce(phrase: string) {
    const { ptr: address } = pronunciation.convert_to_phonemes(phrase, true);
    if (!address) throw new Error("Missing phonemes");
    try {
      const bytes = engine.HEAPU8;
      return Buffer.from(bytes.subarray(address, bytes.indexOf(0, address)))
        .toString()
        .replace(/\([a-z-]+\)|_/g, "")
        .replace(/\s*\|\s*/g, " ")
        .replaceAll("tʃ", "ʧ")
        .replaceAll("dʒ", "ʤ")
        .replaceAll("g", "ɡ")
        .trim();
    } finally {
      engine._free(address);
    }
  }

  return (text: string, language: string) => {
    const code = languageCodes[language];
    if (!code || pronunciation.set_voice(code, 0) !== 0)
      throw new Error("Unsupported speech language");
    const segments = text.split(/([.!?,;:…]+)(?=\s|$)/u);
    let remaining = segments
      .map((part, index) =>
        index % 2 ? part + " " : part.trim() ? pronounce(part) : "",
      )
      .join("")
      .trim();
    const sentences: string[] = [];
    while (remaining.length > maxSymbols) {
      const boundary = remaining.lastIndexOf(" ", maxSymbols);
      const end = boundary > 0 ? boundary : maxSymbols;
      sentences.push(remaining.slice(0, end));
      remaining = remaining.slice(end).trimStart();
    }
    if (remaining) sentences.push(remaining);
    return sentences.map((sentence) =>
      Array.from(sentence, (symbol) => symbol.codePointAt(0)!),
    );
  };
}
