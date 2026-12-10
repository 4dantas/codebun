import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "lsp",
  icon: "CircleAlert",
  contributes: ["panel", "settings", "commands", "editor"],
  name: { pt: "Problemas", en: "Problems" },
  description: { pt: "Servidores de linguagem e a lista de problemas.", en: "Language servers and the problems list." },
  panel: { label: { pt: "Problemas", en: "Problems" }, icon: "ListChecks", onDemand: true },
  settings: { within: "editor" },
  commands: [{
    id: "lsp:panel",
    title: { pt: "Mostrar problemas", en: "Show problems" },
    icon: "CircleAlert",
    group: { pt: "Servidores de linguagem", en: "Language servers" },
    keywords: "problems diagnostics erros lsp",
    action: "panel",
    order: 0,
  }],
});
