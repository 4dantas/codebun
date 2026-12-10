import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "hello",
  icon: "Zap",
  contributes: ["view", "panel", "status", "settings", "commands"],
  name: { pt: "Olá", en: "Hello" },
  description: { pt: "Exemplo com cada tipo de contribuição.", en: "An example with every kind of contribution." },
  requiresEnabledFlag: true,
  view: { order: 1, keywords: "hello olá greeting cumprimento" },
  settings: {},
});
