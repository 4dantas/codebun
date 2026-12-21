import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildWebsite } from "../scripts/build-website";
import { features } from "../website/src/locales/en/features";

const origin = "https://codebun.example";
const timeout = 30000;

async function verifyLinks(directory: string, html: string) {
  const references = html.matchAll(
    /(?:src|srcset|href|data-image)="(\/[^"#]*)/g,
  );
  for (const [, path] of references) {
    const file = path.endsWith("/") ? path + "index.html" : path;
    expect(await Bun.file(join(directory, file)).exists(), path).toBe(true);
  }
}

async function verifyAgentGuides(directory: string, base: string) {
  const readGuide = (filename: string) =>
    Bun.file(join(directory, filename)).text();
  const overview = await readGuide("llms.txt");
  const full = await readGuide("llms-full.txt");
  const catalog = await readGuide("features.md");
  const index = JSON.parse(await readGuide("features.json"));
  expect(index).toHaveLength(features.length);
  expect(overview).toContain(`[Overview and installation](${base}/index.md)`);
  expect(overview).toContain(`[Full guide](${base}/llms-full.txt)`);
  expect(overview).toContain(`[Feature index in JSON](${base}/features.json)`);
  expect(await readGuide("index.md")).toContain("CodeBun-linux-x64.tar.gz");
  expect(full).toContain("CodeBun-windows-x64.zip");
  expect(full).toContain("CodeBun-macos-arm64.zip");
  for (const [position, feature] of features.entries()) {
    const path = "features/" + feature.slug;
    const markdown = await readGuide(path + ".md");
    expect(index[position].slug).toBe(feature.slug);
    expect(index[position].url).toBe(`${base}/${path}/`);
    expect(index[position].markdown).toBe(`${base}/${path}.md`);
    expect(index[position].steps).toHaveLength(3);
    expect(overview).toContain(index[position].markdown);
    expect(catalog).toContain(index[position].markdown);
    expect(markdown).toContain(feature.tip);
    expect(markdown).toContain(index[position].url);
    expect(markdown).not.toContain("undefined");
    for (const [, explanation] of feature.steps) {
      expect(full).toContain(explanation);
      expect(markdown).toContain(explanation);
    }
  }
}

async function verifyPublishedPage(directory: string, path: string) {
  const html = await Bun.file(join(directory, path, "index.html")).text();
  expect(html).toContain('<html lang="en">');
  expect(html).toContain(`rel="canonical" href="${origin}${path}"`);
  expect(html).toContain(`property="og:url" content="${origin}${path}"`);
  expect(html).not.toContain('href="/docs/');
  const alternate = path === "/" ? "/index.md" : path.slice(0, -1) + ".md";
  expect(html).toContain(`type="text/markdown" href="${alternate}"`);
  const encoded = html.match(
    /<script type="application\/ld\+json">([^<]+)<\/script>/,
  );
  const graph = JSON.parse(encoded![1])["@graph"];
  expect(graph).toContainEqual(
    expect.objectContaining({ "@type": "SoftwareApplication" }),
  );
  const page = graph.find((entry: Record<string, string>) =>
    entry["@type"].endsWith("Page"),
  );
  expect(page.url).toBe(origin + path);
  if (path !== "/") {
    expect(page.breadcrumb["@type"]).toBe("BreadcrumbList");
    expect(page.breadcrumb.itemListElement.at(-1).item).toBe(origin + path);
  }
  if (path !== "/" && path !== "/features/")
    expect(html.match(/<figure class="frame"/g)).toHaveLength(3);
  await verifyLinks(directory, html);
}

test(
  "Astro publishes a linked catalogue, twenty tours and a canonical sitemap without the 404",
  async () => {
    const directory = await mkdtemp(
      join(import.meta.dir, "../website/.build-test-"),
    );
    try {
      await buildWebsite(directory, origin);
      await verifyAgentGuides(directory, origin);
      const sitemap = await Bun.file(join(directory, "sitemap.xml")).text();
      const routes = [
        "/",
        "/features/",
        ...features.map((feature) => `/features/${feature.slug}/`),
      ];
      expect(new Set(routes).size).toBe(22);
      const locations = Array.from(
        sitemap.matchAll(/<loc>([^<]+)<\/loc>/g),
        ([, location]) => location,
      );
      expect(locations).toEqual(routes.toSorted().map((path) => origin + path));
      const catalog = await Bun.file(
        join(directory, "features/index.html"),
      ).text();
      for (const path of routes) {
        expect(catalog).toContain(`href="${path}"`);
        await verifyPublishedPage(directory, path);
      }
      const missing = await Bun.file(join(directory, "404.html")).text();
      expect(missing).toContain('content="noindex"');
      expect(missing).not.toContain('rel="canonical"');
      expect(
        await Bun.file(join(directory, "assets/mascot.mesh.gz")).exists(),
      ).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  timeout,
);

test(
  "local builds omit production-only indexing metadata",
  async () => {
    const directory = await mkdtemp(
      join(import.meta.dir, "../website/.build-local-"),
    );
    try {
      await buildWebsite(directory, undefined);
      await verifyAgentGuides(directory, "");
      expect(await Bun.file(join(directory, "sitemap.xml")).exists()).toBe(
        false,
      );
      const homepage = await Bun.file(join(directory, "index.html")).text();
      expect(homepage).not.toContain('rel="canonical"');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  timeout,
);
