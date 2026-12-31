import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "computer-control",
  requiresEnabledFlag: true,
  icon: "MousePointer2",
  contributes: ["settings"],
  name: {
    pt: "Copiloto",
    en: "Copiloto",
    es: "Copiloto",
    fr: "Copiloto",
    de: "Copiloto",
  },
  description: {
    pt: "Mencione @Copiloto para pedir ao agente que veja a tela e use o mouse e o teclado com sua permissão.",
    en: "Mention @Copiloto to ask your agent to view the screen and use your mouse and keyboard with your permission.",
    es: "Menciona a @Copiloto para pedirle al agente que vea la pantalla y use el ratón y el teclado con tu permiso.",
    fr: "Mentionnez @Copiloto pour demander à l’agent de voir l’écran et d’utiliser la souris et le clavier avec votre autorisation.",
    de: "Erwähne @Copiloto, damit der Agent mit deiner Erlaubnis den Bildschirm sehen und Maus und Tastatur bedienen kann.",
  },
  settings: {},
});
