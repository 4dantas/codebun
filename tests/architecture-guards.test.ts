import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const knownViolations: string[] = JSON.parse(read("tests/fixtures/architecture-known-violations.json"));

interface LayerRule {
  layer: string;
  mayImport: string[];
}

const typeScriptLayers: LayerRule[] = [
  { layer: "src/domain", mayImport: ["src/domain", "src/i18n"] },
  { layer: "src/ports", mayImport: ["src/domain", "src/ports"] },
  {
    layer: "src/application",
    mayImport: ["src/domain", "src/ports", "src/application", "src/i18n"],
  },
  {
    layer: "src/presentation",
    mayImport: ["src/domain", "src/ports", "src/application", "src/presentation", "src/i18n"],
  },
  { layer: "src/i18n", mayImport: ["src/i18n"] },
  {
    layer: "src/adapters",
    mayImport: [
      "src/domain",
      "src/ports",
      "src/application",
      "src/adapters",
      "src/presentation",
      "src/i18n",
    ],
  },
  {
    layer: "desktop/src/features/api",
    mayImport: ["desktop/src/features/api", "desktop/src/contracts", "src/domain"],
  },
  {
    layer: "desktop/src/contracts",
    mayImport: [
      "desktop/src/contracts",
      "desktop/src/features/api",
      "src/domain",
      "src/ports",
      "src/i18n",
    ],
  },
  {
    layer: "desktop/src/remote-page",
    mayImport: [
      "desktop/src/remote-page",
      "desktop/src/contracts",
      "src/domain",
      "src/presentation",
      "src/i18n",
      "assets",
    ],
  },
];

const featureFolders = "desktop/src/features/";
const featureKernel = ["api", "kernel"];

const productionTypeScript = ["src", "desktop/src"]
  .flatMap((folder) => [...new Bun.Glob(`${folder}/**/*.{ts,tsx}`).scanSync({ cwd: root })])
  .filter((path) => !/\.(test|fixture)\.tsx?$|\.d\.ts$/.test(path))
  .sort();

const importSpecifier =
  /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;'"]*?from\s+"(\.[^"]+)"|import\("(\.[^"]+)"\)|(?:^|\n)\s*import\s+"(\.[^"]+)"/g;

function importedPaths(path: string) {
  return [...read(path).matchAll(importSpecifier)].map((match) =>
    normalize(join(dirname(path), (match[1] ?? match[2] ?? match[3])!)),
  );
}

const isInside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

function layerOf(path: string) {
  return typeScriptLayers.find((rule) => isInside(path, rule.layer));
}

function featureOf(path: string) {
  if (!path.startsWith(featureFolders)) return undefined;
  const [name, ...rest] = path.slice(featureFolders.length).split("/");
  return rest.length > 0 && !featureKernel.includes(name!) ? name : undefined;
}

function typeScriptViolations() {
  const found: string[] = [];
  for (const path of productionTypeScript) {
    const rule = layerOf(path);
    const feature = featureOf(path);
    for (const imported of importedPaths(path)) {
      const edge = `${path} -> ${imported}`;
      if (path.startsWith("src/") && imported.startsWith("desktop/"))
        found.push(`${edge} (the core never imports the desktop app)`);
      else if (rule && !rule.mayImport.some((folder) => isInside(imported, folder)))
        found.push(`${edge} (${rule.layer} may import only ${rule.mayImport.join(", ")})`);
      else if (
        feature &&
        !isInside(imported, `${featureFolders}${feature}`) &&
        !isInside(imported, `${featureFolders}api`)
      )
        found.push(`${edge} (a feature imports only features/api and its own folder)`);
      else if (
        !feature &&
        featureOf(imported) &&
        path !== `${featureFolders}registry.host.ts`
      )
        found.push(`${edge} (only features/registry.host.ts imports a feature)`);
    }
  }
  return found;
}

const remotePage = "desktop/src/remote-page";
const remotePageLayers: LayerRule[] = [
  { layer: "i18n", mayImport: ["i18n"] },
  { layer: "design", mayImport: ["design", "i18n"] },
  { layer: "host", mayImport: ["host", "design", "i18n"] },
  { layer: "shell", mayImport: ["shell", "host", "design", "i18n"] },
  { layer: "conversation", mayImport: ["conversation", "shell", "host", "design", "i18n"] },
  { layer: "screens", mayImport: ["screens", "conversation", "shell", "host", "design", "i18n"] },
];

const remotePageLayerOf = (path: string) =>
  isInside(path, remotePage) ? path.slice(remotePage.length + 1).split("/")[0] : undefined;

function remotePageViolations() {
  const found: string[] = [];
  for (const path of productionTypeScript) {
    const rule = remotePageLayers.find((candidate) => candidate.layer === remotePageLayerOf(path));
    if (!rule) continue;
    for (const imported of importedPaths(path)) {
      const importedLayer = remotePageLayerOf(imported);
      if (importedLayer && !rule.mayImport.includes(importedLayer))
        found.push(
          `${path} -> ${imported} (remote-page/${rule.layer} may import only ${rule.mayImport.join(", ")})`,
        );
    }
  }
  return found;
}

const nativeSource = "desktop/native/src";
const nativeLayers: LayerRule[] = [
  { layer: "design", mayImport: ["design"] },
  { layer: "host", mayImport: ["host", "design"] },
  { layer: "shell", mayImport: ["shell", "host", "design"] },
  { layer: "conversation", mayImport: ["conversation", "shell", "host", "design"] },
  { layer: "screens", mayImport: ["screens", "conversation", "shell", "host", "design"] },
];

function nativeViolations() {
  const found: string[] = [];
  const files = [...new Bun.Glob("**/*.rs").scanSync({ cwd: join(root, nativeSource) })].sort();
  for (const file of files) {
    const rule = nativeLayers.find((candidate) => file.startsWith(`${candidate.layer}/`));
    if (!rule) continue;
    const imported = new Set(
      [...read(join(nativeSource, file)).matchAll(/\bcrate::([a-z_]+)/g)].map((match) => match[1]!),
    );
    for (const module of [...imported].sort())
      if (!rule.mayImport.includes(module))
        found.push(
          `${nativeSource}/${file} -> crate::${module} (${rule.layer} may use only ${rule.mayImport.join(", ")})`,
        );
  }
  return found;
}

const allViolations = () => [...typeScriptViolations(), ...remotePageViolations(), ...nativeViolations()];

const withoutReason = (violation: string) => violation.replace(/ \(.*\)$/, "");

test("the guards read every form of import", () => {
  const source = [
    'import { a } from "./named";',
    'import type { B } from "./typed";',
    'export * from "./exported";',
    'import "./for-its-effect";',
    'const lazy = import("./on-demand");',
    'import { external } from "react";',
  ].join("\n");
  const specifiers = [...source.matchAll(importSpecifier)].map((match) => match[1] ?? match[2] ?? match[3]);
  expect(specifiers).toEqual(["./named", "./typed", "./exported", "./for-its-effect", "./on-demand"]);
});

test("the layout the guards describe exists", () => {
  for (const rule of typeScriptLayers) expect(existsSync(join(root, rule.layer))).toBe(true);
  for (const rule of nativeLayers) expect(existsSync(join(root, nativeSource, rule.layer))).toBe(true);
  for (const rule of remotePageLayers) expect(existsSync(join(root, remotePage, rule.layer))).toBe(true);
  expect(productionTypeScript.length).toBeGreaterThan(200);
});

test("dependencies point inward, except the known violations", () => {
  const known = new Set<string>(knownViolations);
  const fresh = allViolations().filter(
    (violation) => !known.has(withoutReason(violation)),
  );
  expect(fresh).toEqual([]);
});

test("the known violations only shrink", () => {
  const current = new Set(allViolations().map(withoutReason));
  const repaired = knownViolations.filter((violation) => !current.has(violation));
  expect(repaired).toEqual([]);
});
