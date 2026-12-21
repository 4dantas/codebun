import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "git",
  icon: "GitBranch",
  contributes: ["view", "status"],
  name: { pt: "Controle de versão", en: "Source control", es: "Control de versiones", fr: "Contrôle de version", de: "Versionskontrolle" },
  description: { pt: "Commits, branches, stash e diffs do projeto.", en: "Commits, branches, stash and diffs of the project.", es: "Commits, ramas, stash y diferencias del proyecto.", fr: "Commits, branches, stash et différences du projet.", de: "Commits, Branches, Stash und Diffs des Projekts." },
  view: {
    keywords: "git commit branch stash worktree diff pull request",
    isHiddenFromTabBar: true,
    order: 0,
  },
  commands: [{
    id: "editor:blame",
    title: { pt: "Alternar blame", en: "Toggle blame", es: "Mostrar u ocultar Git blame", fr: "Afficher ou masquer Git blame", de: "Git Blame ein- oder ausblenden" },
    icon: "GitBranch",
    group: { pt: "Editor", en: "Editor", es: "Editor", fr: "Éditeur", de: "Editor" },
    keywords: "git blame autor author linha line",
    action: "toggleBlame",
    requiresEnabledFlag: true,
    order: 2,
  }],
});
