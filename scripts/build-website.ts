import { cp, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { writeAgentGuides } from "./website-discovery";
import { productionOrigin, writeCrawlerFiles } from "./website-indexing.ts";

const website = join(import.meta.dir, "../website");
const destination = join(website, "dist");
const packedMesh = "assets/mascot.mesh.gz";
const sourceMesh = "assets/mascot.mesh";

async function renderPages(staging: string, origin: string | undefined) {
  const astro = Bun.spawn(
    ["bun", "run", "astro", "build", "--outDir", staging],
    {
      cwd: website,
      stdout: "inherit",
      stderr: "inherit",
      env: { ...process.env, SITE_URL: origin, ASTRO_TELEMETRY_DISABLED: "1" },
    },
  );
  if ((await astro.exited) !== 0) throw new Error("Astro build failed");
  const pages = Array.from(new Bun.Glob("**/index.html").scanSync(staging));
  if (!pages.includes("index.html"))
    throw new Error("Missing website homepage");
  await writeCrawlerFiles(
    staging,
    origin,
    pages.map((page) => "/" + page.slice(0, -"index.html".length)),
  );
  return Promise.all(pages.map((page) => Bun.file(join(staging, page)).text()));
}

async function bundleResources(staging: string) {
  const entrypoints = [
    "styles.css",
    "motion.js",
    "ascii-field.js",
    "mascot.js",
  ].map((filename) => join(website, filename));
  const bundle = await Bun.build({
    entrypoints,
    minify: true,
    external: ["/assets/*"],
    define: { PACKED_MASCOT_MESH: JSON.stringify("/" + packedMesh) },
  });
  for (const output of bundle.outputs)
    await Bun.write(join(staging, basename(output.path)), output);
  return Promise.all(bundle.outputs.map((output) => output.text()));
}

async function embedHomepageStyles(staging: string) {
  const homepage = join(staging, "index.html");
  const html = await Bun.file(homepage).text();
  const stylesheet = '<link rel="stylesheet" href="/styles.css">';
  if (!html.includes(stylesheet)) throw new Error("Homepage stylesheet link is missing.");
  const styles = await Bun.file(join(staging, "styles.css")).text();
  await Bun.write(homepage, html.replace(stylesheet, () => `<style>${styles}</style>`));
}

export async function buildWebsite(
  staging: string,
  origin: string | undefined,
) {
  const pages = await renderPages(staging, origin);
  const resources = await bundleResources(staging);
  await embedHomepageStyles(staging);
  const overview = await Bun.file(join(website, "llms.txt")).text();
  await writeAgentGuides(staging, origin, overview);
  await copyAssets(staging, [...pages, ...resources]);
}

async function copyAssets(staging: string, sources: string[]) {
  const assets = new Set([
    "assets/share-card.png",
    "assets/dm-sans-LICENSE.txt",
    "assets/dm-mono-LICENSE.txt",
    "assets/gsap/NOTICE.txt",
  ]);
  for (const source of sources) {
    for (const [asset] of source.matchAll(/\bassets\/[\w./-]+/g))
      assets.add(asset);
  }
  assets.delete(sourceMesh);
  assets.delete(packedMesh);
  for (const asset of assets)
    await cp(join(website, asset), join(staging, asset));
  await mkdir(join(staging, "assets"), { recursive: true });
  const meshBytes = await Bun.file(join(website, sourceMesh)).arrayBuffer();
  await Bun.write(
    join(staging, packedMesh),
    gzipSync(new Uint8Array(meshBytes), { level: 9 }),
  );
}

if (import.meta.main) {
  const staging = await mkdtemp(join(website, ".build-"));
  try {
    await buildWebsite(staging, productionOrigin());
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
