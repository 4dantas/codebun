import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "hello",
  icon: "Zap",
  contributes: ["view", "panel", "status", "settings", "commands"],
  name: { pt: "Olá", en: "Hello", es: "Hola", fr: "Bonjour", de: "Hallo" },
  description: { pt: "Exemplo com cada tipo de contribuição.", en: "An example with every kind of contribution.", es: "Un ejemplo con todo tipo de aportes.", fr: "Un exemple avec toutes sortes de contributions.", de: "Beispiel für alle Arten von Beiträgen." },
  requiresEnabledFlag: true,
  view: { order: 1, keywords: "hello olá greeting cumprimento" },
  settings: {},
});
