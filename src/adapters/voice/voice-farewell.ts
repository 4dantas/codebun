import type { Locale } from "../../i18n";

const hangupCommands = new Set([
  "pode desligar",
  "pode desligar a ligacao",
  "pode encerrar a ligacao",
  "pode finalizar a ligacao",
  "encerrar a ligacao",
  "encerra a ligacao",
  "encerre a ligacao",
  "desligar a ligacao",
  "desliga a ligacao",
  "desligue a ligacao",
  "hang up",
  "end the call",
  "you can hang up",
]);

function closingWords(text: string) {
  if (/[?¿"“”‘’«»'`]/u.test(text)) return "";
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim();
}

export function isHangupCommand(text: string) {
  const command = closingWords(text)
    .replace(/^(?:(?:ok|okay|obrigad[oa]|valeu|por favor|thanks|thank you|please) )+/, "")
    .replace(/ (?:por favor|please)$/, "");
  return hangupCommands.has(command);
}

const farewells: Record<Locale, RegExp> = {
  pt: /^(?:tchau|ate mais|ate logo|ate amanha|adeus)(?: (?:tchau|ate mais|ate logo|obrigad[oa]|valeu|bom dia|boa noite))*$/,
  en: /^(?:(?:ok|okay|well|thanks|thank you|you can hang up|all right) )*(?:bye|goodbye|see you later)(?: (?:bye|thanks|thank you))?$/,
  es: /^(?:(?:bueno|vale|gracias|muchas gracias) )*(?:adios|hasta luego|chao)(?: gracias)?$/,
  fr: /^(?:(?:bon|alors|merci|merci beaucoup) )*(?:au revoir|a bientot)(?: merci)?$/,
  de: /^(?:(?:also|gut|danke|vielen dank) )*(?:tschuss|auf wiedersehen|bis bald)(?: danke)?$/,
};

export function isCallFarewell(text: string, language: Locale) {
  let words = closingWords(text);
  if (language === "pt") {
    words = words
      .replace(/^(?:(?:ah|bom|entao|ta|ta bom|beleza|ok|perfeito|valeu|muito obrigad[oa]|obrigad[oa]|era isso|e isso|por hoje e so) )+/, "")
      .replace(/^pode (?:terminar|desligar|encerrar|finalizar)(?: a (?:chamada|ligacao))? (?:(?:obrigad[oa]|valeu|entao) )*/, "");
  }
  return farewells[language].test(words);
}
