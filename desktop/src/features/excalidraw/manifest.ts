import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "excalidraw",
  icon: "PenTool",
  contributes: ["commands", "whiteboard", "fileEditor"],
  name: { pt: "Quadro", en: "Whiteboard", es: "Pizarra", fr: "Tableau blanc", de: "Whiteboard" },
  description: {
    pt: "Quadro de desenho no painel lateral (com tela cheia) e editor de arquivos .excalidraw.",
    en: "Side-panel whiteboard (with fullscreen maximize) and .excalidraw file editor.", es: "Pizarra lateral (con modo de pantalla completa) y editor de archivos .excalidraw.", fr: "Tableau blanc à panneau latéral (avec maximisation en plein écran) et éditeur de fichiers .excalidraw.", de: "Whiteboard im Seitenbereich mit Vollbildmodus und Editor für .excalidraw-Dateien.",
  },
  publisher: "Excalidraw · MIT",
  homepage: "https://github.com/excalidraw/excalidraw",
  license: "MIT",
  commands: [{
    id: "excalidraw:open",
    title: { pt: "Abrir quadro", en: "Open whiteboard", es: "Abrir pizarra", fr: "Ouvrir le tableau blanc", de: "Whiteboard öffnen" },
    icon: "PenTool",
    group: { pt: "Quadro", en: "Whiteboard", es: "Pizarra", fr: "Tableau blanc", de: "Whiteboard" },
    keywords: "excalidraw desenho draw quadro whiteboard sketch diagrama diagram",
    action: "whiteboard",
    order: 1,
  }],
});
