import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "lsp",
  icon: "CircleAlert",
  contributes: ["panel", "settings", "commands", "editor"],
  name: { pt: "Problemas", en: "Problems", es: "Problemas", fr: "Problèmes" },
  description: { pt: "Servidores de linguagem e a lista de problemas.", en: "Language servers and the problems list.", es: "Servidores de lenguaje y la lista de problemas.", fr: "Les serveurs de langage et la liste des problèmes." },
  panel: { label: { pt: "Problemas", en: "Problems", es: "Problemas", fr: "Problèmes" }, icon: "ListChecks", onDemand: true },
  settings: { within: "editor" },
  commands: [{
    id: "lsp:panel",
    title: { pt: "Mostrar problemas", en: "Show problems", es: "Mostrar problemas", fr: "Afficher les problèmes" },
    icon: "CircleAlert",
    group: { pt: "Servidores de linguagem", en: "Language servers", es: "Servidores de lenguaje", fr: "Serveurs de langage" },
    keywords: "problems diagnostics erros lsp",
    action: "panel",
    order: 0,
  }],
});
