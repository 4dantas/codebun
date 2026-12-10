import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "dashboard",
  icon: "ChartColumn",
  contributes: ["view"],
  name: { pt: "Painel", en: "Dashboard" },
  description: { pt: "Métricas de tokens, custo, agentes e ferramentas.", en: "Tokens, cost, agents and tools at a glance." },
  view: {
    group: "settings",
    order: 2,
    keywords: "dashboard painel métricas metrics custos cost",
  },
});
