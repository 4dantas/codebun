import { autopilotFeatureId, defineFeature } from "../api/manifest";

export default defineFeature({
  id: autopilotFeatureId,
  requiresEnabledFlag: true,
  icon: "Monitor",
  contributes: ["settings"],
  name: { pt: "Autopiloto", en: "Autopiloto", es: "Autopiloto", fr: "Autopiloto", de: "Autopiloto" },
  description: {
    pt: "Uma tela Linux para o agente trabalhar enquanto você usa seu computador.",
    en: "A Linux screen for your agent while you use your computer.",
    es: "Una pantalla Linux para tu agente mientras usas tu equipo.",
    fr: "Un écran Linux pour votre agent pendant que vous utilisez votre ordinateur.",
    de: "Ein Linux-Bildschirm für deinen Agenten, während du deinen Computer nutzt.",
  },
  settings: {},
});
