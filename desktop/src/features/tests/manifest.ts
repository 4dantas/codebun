import { defineFeature } from "../api/manifest";
export default defineFeature({
  id: "tests",
  isHiddenFromCatalog: true,
  name: { pt: "Testes", en: "Tests", es: "Pruebas", fr: "Tests", de: "Tests" },
  description: { pt: "Descobre e roda os testes do projeto.", en: "Finds and runs the project tests.", es: "Encuentra y ejecuta las pruebas del proyecto.", fr: "Trouve et exécute les tests du projet.", de: "Findet die Tests des Projekts und führt sie aus." },
  commands: [{
    id: "editor:clear-test-runs",
    title: { pt: "Limpar resultado das execuções", en: "Clear run results", es: "Borrar resultados de las pruebas", fr: "Effacer les résultats des tests", de: "Testergebnisse löschen" },
    icon: "Trash2",
    group: { pt: "Editor", en: "Editor", es: "Editor", fr: "Éditeur", de: "Editor" },
    keywords: "testes tests resultado result limpar clear run executar",
    action: "clearTestRuns",
    requiresEnabledFlag: true,
    order: 3,
  }],
});
