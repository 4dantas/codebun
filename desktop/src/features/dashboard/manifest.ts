import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "dashboard",
  icon: "ChartColumn",
  contributes: ["view"],
  name: { pt: "Painel", en: "Dashboard", es: "Panel", fr: "Tableau de bord", de: "Dashboard" },
  description: { pt: "Métricas de tokens, custo, agentes e ferramentas.", en: "Tokens, cost, agents and tools at a glance.", es: "Tokens, costes, agentes y herramientas de un vistazo.", fr: "Jetons, coûts, agents et outils en un coup d'œil.", de: "Tokens, Kosten, Agenten und Tools im Überblick." },
  view: {
    group: "settings",
    order: 2,
    keywords: "dashboard painel métricas metrics custos cost",
  },
});
