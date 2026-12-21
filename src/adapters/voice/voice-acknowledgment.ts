import { isLocale, type Locale } from "../../i18n";
import { textIn } from "../../i18n/core";

const minimumWords = 12;
const maximumTopics = 3;
const minimumTopics = 2;
const topics: Record<Locale, string[]> = {
  pt: ["layout", "qualidade", "confiabilidade", "desempenho", "testes", "segurança", "acessibilidade", "voz", "entonação", "documentação", "velocidade", "custos"],
  en: ["layout", "quality", "reliability", "performance", "tests", "security", "accessibility", "voice", "intonation", "documentation", "speed", "costs"],
  es: ["diseño", "calidad", "fiabilidad", "rendimiento", "pruebas", "seguridad", "accesibilidad", "voz", "entonación", "documentación", "velocidad", "costes"],
  fr: ["qualité", "fiabilité", "performance", "tests", "sécurité", "accessibilité", "voix", "intonation", "documentation", "vitesse", "coûts"],
  de: ["Layout", "Qualität", "Zuverlässigkeit", "Leistung", "Tests", "Sicherheit", "Barrierefreiheit", "Stimme", "Betonung", "Dokumentation", "Geschwindigkeit", "Kosten"],
};

function topicList(words: string[], language: Locale) {
  const vocabulary = new Map(topics[language].map((word) => [word.toLowerCase(), word]));
  const mentioned = new Set<string>();
  for (const word of words) {
    const topic = vocabulary.get(word);
    if (topic) mentioned.add(topic);
    if (mentioned.size === maximumTopics) break;
  }
  if (mentioned.size < minimumTopics) return;
  return new Intl.ListFormat(language).format(mentioned);
}

export function callAcknowledgment(utterance: string, language: string, previous?: string, prepared?: string) {
  if (!isLocale(language)) return;
  const words = utterance.toLowerCase().match(/\p{L}+/gu);
  if (!words || words.length < minimumWords) return;
  const subjects = topicList(words, language);
  const variants = subjects
    ? textIn(language, "call.topics", { topics: subjects })
    : textIn(language, "call.checking");
  const choices = variants.split("\n").filter((phrase) => phrase !== previous);
  if (prepared && choices.includes(prepared)) return prepared;
  return choices[Math.floor(Math.random() * choices.length)];
}
