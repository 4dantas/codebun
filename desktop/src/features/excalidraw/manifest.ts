import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "excalidraw",
  icon: "PenTool",
  contributes: ["commands", "whiteboard", "fileEditor"],
  name: { pt: "Quadro", en: "Whiteboard" },
  description: {
    pt: "Quadro de desenho no painel lateral (com tela cheia) e editor de arquivos .excalidraw.",
    en: "Side-panel whiteboard (with fullscreen maximize) and .excalidraw file editor.",
  },
  publisher: "Excalidraw · MIT",
  homepage: "https://github.com/excalidraw/excalidraw",
  license: "MIT",
  commands: [{
    id: "excalidraw:open",
    title: { pt: "Abrir quadro", en: "Open whiteboard" },
    icon: "PenTool",
    group: { pt: "Quadro", en: "Whiteboard" },
    keywords: "excalidraw desenho draw quadro whiteboard sketch diagrama diagram",
    action: "whiteboard",
    order: 1,
  }],
});
