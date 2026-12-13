import { cp, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { addIndexingMetadata, productionOrigin, writeCrawlerFiles } from "./website-indexing.ts";

const website = join(import.meta.dir, "../website");
const destination = join(website, "dist");
const packedMesh = "assets/mascot.mesh.gz";
const sourceMesh = "assets/mascot.mesh";
const staging = await mkdtemp(join(website, ".build-"));

async function writeHomepage(html: string, origin: string | undefined) {
  const styles = await Bun.file(join(staging, "styles.css")).text();
  const stylesheet = '<link rel="stylesheet" href="styles.css">';
  if (!html.includes(stylesheet)) throw new Error("Homepage stylesheet link is missing.");
  const homepage = html.replace(stylesheet, () => `<style>${styles}</style>`);
  await Bun.write(join(staging, "index.html"), addIndexingMetadata(homepage, origin));
}

async function buildWebsite() {
  const html = await Bun.file(join(website, "index.html")).text();
  const entrypoints = Array.from(
    html.matchAll(/(?:src|href)="([\w-]+\.(?:js|css))"/g),
    ([, filename]) => join(website, filename),
  );
  const bundle = await Bun.build({
    entrypoints,
    minify: true,
    external: ["assets/*"],
    define: { PACKED_MASCOT_MESH: JSON.stringify(packedMesh) },
  });
  const sources = [html];
  const origin = productionOrigin();
  await writeCrawlerFiles(staging, origin);
  for (const filename of ["llms.txt", "404.html"])
    await cp(join(website, filename), join(staging, filename));
  for (const output of bundle.outputs) {
    await Bun.write(join(staging, basename(output.path)), output);
    sources.push(await output.text());
  }

  await writeHomepage(html, origin);
  await copyAssets(sources);
}

async function copyAssets(sources: string[]) {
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

try {
  await buildWebsite();
  await rm(destination, { recursive: true, force: true });
  await rename(staging, destination);
} finally {
  await rm(staging, { recursive: true, force: true });
}
