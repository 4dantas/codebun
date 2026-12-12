import { defineFeature } from "../api/manifest";
export default defineFeature({
  id: "tests",
  isHiddenFromCatalog: true,
  name: { pt: "Testes", en: "Tests" },
  description: { pt: "Descobre e roda os testes do projeto.", en: "Finds and runs the project tests." },
  commands: [{
    id: "editor:clear-test-runs",
    title: { pt: "Limpar resultado das execuções", en: "Clear run results" },
    icon: "Trash2",
    group: { pt: "Editor", en: "Editor" },
    keywords: "testes tests resultado result limpar clear run executar",
    action: "clearTestRuns",
    requiresEnabledFlag: true,
    order: 3,
  }],
});
