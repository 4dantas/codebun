import { defineFeature } from "../api/manifest";

export default defineFeature({
  id: "git",
  icon: "GitBranch",
  contributes: ["view", "status"],
  name: { pt: "Controle de versão", en: "Source control" },
  description: { pt: "Commits, branches, stash e diffs do projeto.", en: "Commits, branches, stash and diffs of the project." },
  view: {
    keywords: "git commit branch stash worktree diff pull request",
    isHiddenFromTabBar: true,
    order: 0,
  },
  commands: [{
    id: "editor:blame",
    title: { pt: "Alternar blame", en: "Toggle blame" },
    icon: "GitBranch",
    group: { pt: "Editor", en: "Editor" },
    keywords: "git blame autor author linha line",
    action: "toggleBlame",
    requiresEnabledFlag: true,
    order: 2,
  }],
});
