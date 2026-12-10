import { defineFeature } from "../api/manifest";
export default defineFeature({
  id: "tests",
  isHiddenFromCatalog: true,
  name: { pt: "Testes", en: "Tests" },
  description: { pt: "Descobre e roda os testes do projeto.", en: "Finds and runs the project tests." },
});
