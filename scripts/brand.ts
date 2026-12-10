import { Resvg } from "@resvg/resvg-js";
import { mkdir, rm } from "node:fs/promises";

const TINTA = "#0B0F14";
const GRAFITE = "#161C24";
const NEVOA = "#F2F5F0";
const AMBAR = "#FFB627";
const AMBAR_ESCURO = "#C97A00";

const brand = new URL("../assets/brand/", import.meta.url).pathname;
const master = (name: string) => Bun.file(`${brand}codebun-${name}.svg`).text();
const png = (svg: string, size: number) =>
  new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();

for (const dir of [`${brand}variants`, `${brand}png`])
  await rm(dir, { recursive: true, force: true });
await mkdir(`${brand}png`, { recursive: true });

const logo = await master("logo");
const variant = (name: string, svg: string) =>
  Bun.write(`${brand}variants/codebun-${name}.svg`, svg);
await variant(
  "logo-light",
  logo.replace(NEVOA, TINTA).replace(AMBAR, AMBAR_ESCURO),
);
await variant("logo-amber", logo.replace(NEVOA, TINTA).replace(AMBAR, NEVOA));
await variant("logo-current", logo.replace(NEVOA, "currentColor"));

const marksByCuts = {
  3: { svg: await master("mark-3-tile"), height: 0.397 },
  2: { svg: await master("mark-2"), height: 0.406 },
  1: { svg: await master("mark-1"), height: 0.4375 },
};
type Cuts = keyof typeof marksByCuts;
const cutsFor = (pixels: number): Cuts => (pixels < 34 ? 1 : pixels < 68 ? 2 : 3);
const tiles = {
  amber: [AMBAR, TINTA],
  grafite: [GRAFITE, AMBAR],
  light: [NEVOA, AMBAR_ESCURO],
} as const;
type Tile = keyof typeof tiles;

function icon(tile: Tile, cuts: Cuts) {
  const [background, foreground] = tiles[tile];
  const { svg, height } = marksByCuts[cuts];
  const [, viewBoxWidth, viewBoxHeight] = svg.match(/viewBox="0 0 (\S+) (\S+)"/)!.map(Number);
  const scale = (100 * height) / viewBoxHeight!;
  const round = (value: number) => Number(value.toFixed(3));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" aria-label="CodeBun">
  <rect x="0" y="0" width="100" height="100" rx="23" fill="${background}"/>
  <path fill="${foreground}" transform="translate(${round(50 - (viewBoxWidth! * scale) / 2)} ${round(50 - (viewBoxHeight! * scale) / 2)}) scale(${round(scale)})" d="${svg.match(/ d="([^"]+)"/)![1]}"/>
</svg>
`;
}

const windowsIcoSizes = [16, 24, 32, 48, 64, 128, 256];
const pngSizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
for (const cuts of [3, 2, 1] as const) {
  const svg = await master(`mark-${cuts}`);
  await variant(`mark-${cuts}-light`, svg.replace(AMBAR, AMBAR_ESCURO));
  await variant(`mark-${cuts}-current`, svg.replace(AMBAR, "currentColor"));
  for (const tile of Object.keys(tiles) as Tile[])
    await variant(`icon-${tile}-${cuts}`, icon(tile, cuts));
}
for (const tile of Object.keys(tiles) as Tile[])
  for (const size of pngSizes)
    await Bun.write(
      `${brand}png/codebun-icon-${tile}-${size}.png`,
      png(icon(tile, cutsFor(size)), size),
    );

const windowsIcoPath = `${brand}codebun.ico`;
await Bun.$`magick ${windowsIcoSizes.map((size) => `${brand}png/codebun-icon-grafite-${size}.png`)} ${windowsIcoPath}`;
