const farewellPhrases = [
  "pode desligar",
  "pode encerrar",
  "pode finalizar",
  "encerrar a ligacao",
  "encerra a ligacao",
  "encerre a ligacao",
  "desligar a ligacao",
  "desliga a ligacao",
  "desligue a ligacao",
  "pode desligar a ligacao",
  "tchau tchau",
  "tchau",
  "ate logo",
  "ate mais",
  "ate a proxima",
  "ate amanha",
  "falou",
  "obrigado",
  "obrigada",
  "muito obrigado",
  "muito obrigada",
  "valeu",
  "desligar",
  "desliga",
  "encerrar",
  "hang up",
  "end the call",
  "you can hang up",
  "goodbye",
  "bye bye",
  "bye",
  "see you",
  "thank you",
  "thanks",
];

const farewellPhrasesLongestFirst = farewellPhrases.toSorted(
  (first, second) => second.length - first.length,
);

const fillerWords = new Set(
  "ok okay certo beleza perfeito otimo entendi entao bom e pode ja agora isso era so por hoje enquanto mais uma vez a ligacao voce pra para mim favor muito that's thats all for now today great alright then please you can very much lot".split(" "),
);

function normalized(text: string) {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isFarewell(text: string) {
  let remaining = ` ${normalized(text)} `;
  let hasFarewell = false;
  for (const phrase of farewellPhrasesLongestFirst) {
    const spaced = ` ${phrase} `;
    while (remaining.includes(spaced)) {
      hasFarewell = true;
      remaining = remaining.replace(spaced, " ");
    }
  }
  return hasFarewell && remaining.trim().split(" ").filter(Boolean).every((word) => fillerWords.has(word));
}
