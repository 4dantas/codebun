import { join } from "node:path";
import { ICON_SOURCES } from "../src/remote-page/design/icon-sources";
import { NATIVE_SOLAR_SOURCES } from "./native-icon-sources";

type IconName = keyof typeof ICON_SOURCES;
type Drawings = {
  width: number;
  height: number;
  icons: Record<string, { body: string } | undefined>;
  aliases?: Record<string, { parent: string } | undefined>;
};

const readDrawings = (packageName: string): Promise<Drawings> =>
  Bun.file(
    Bun.resolveSync(`${packageName}/icons.json`, import.meta.dir),
  ).json();

const [lucide, solar] = await Promise.all([
  readDrawings("@iconify-json/lucide"),
  readDrawings("@iconify-json/solar"),
]);
const names = (Object.keys(ICON_SOURCES) as IconName[]).sort((a, b) =>
  a.localeCompare(b),
);

const packs = {
  lucide: {
    drawings: lucide,
    size: 24,
    weights: ["rest", "bold"],
    notice: `ISC License
Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2026 as part of Feather (MIT).
All other copyright (c) for Lucide are held by Lucide Contributors 2026.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`,
  },
  solar: {
    drawings: solar,
    size: 24,
    weights: ["-line-duotone", "-bold-duotone"],
    notice: `Solar by 480 Design (https://www.figma.com/community/file/1166831539721848736)
CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/)
Coordinates rounded and some glyphs rotated.`,
  },
} as const;

const SOLAR_PREVIEW_NAMES = [
  "window-frame",
  "folder-open",
  "dialog-2",
  "share-circle",
  "programming",
  "git-branch",
  "magnifier",
  "palette-2",
  "settings",
  "widget-4",
  "table",
  "earth",
  "file-code",
  "gallery",
  "bot",
  "microphone",
  "soundwave",
  "phone",
  "pin",
  "lock",
  "paperclip",
  "shield-check",
  "plain",
  "bolt",
];

function applyLucideStroke(markup: string, width: string) {
  if (/stroke-width="/.test(markup)) {
    return markup.replace(/stroke-width="[^"]*"/g, `stroke-width="${width}"`);
  }
  return `<g stroke-width="${width}">${markup}</g>`;
}

function renderIconMarkup(
  packId: keyof typeof packs,
  source: string,
  suffix: string,
  name = source,
) {
  const { drawings, size } = packs[packId];
  const [base = source, rotation] = source.split("@");
  const key = packId === "lucide" ? base : base + suffix;
  const alias = drawings.aliases?.[key];
  const drawing =
    drawings.icons[key]?.body ??
    (alias && Object.keys(alias).length === 1
      ? drawings.icons[alias.parent]?.body
      : undefined);
  if (!drawing)
    throw new Error(
      `${packId} has no supported drawing "${key}" for "${name}".`,
    );
  const foreign = drawing.match(
    / id="| (?:fill|stroke)="(?!currentColor"|none")[^"]*"/,
  );
  if (foreign)
    throw new Error(
      `"${key}" (icon "${name}") has${foreign[0]}: pick another drawing.`,
    );
  const markup =
    packId === "solar"
      ? roundSolarDecimals(drawing)
      : applyLucideStroke(drawing, suffix === "bold" ? "2.25" : "1.75");
  if (!rotation) return markup;
  const degrees = Number(rotation);
  if (!Number.isInteger(degrees))
    throw new Error(`Invalid rotation for "${name}": ${rotation}`);
  return `<g transform="rotate(${degrees} ${size / 2} ${size / 2})">${markup}</g>`;
}

export const roundSolarDecimals = (drawing: string) =>
  drawing.replace(/(?<![\d.])(?:0|[1-9]\d*)?\.\d{3,}(?![\d.])/g, (number) =>
    String(Math.round(Number(number) * 100) / 100).replace(/^0\./, "."),
  );

function generatePack(packId: keyof typeof packs) {
  const { drawings, size, weights } = packs[packId];
  if (drawings.width !== size || drawings.height !== size)
    throw new Error(`${packId} is no longer drawn on ${size}×${size}.`);
  const entries = names.map((name) => {
    const source = ICON_SOURCES[name][packId];
    const variants = weights.map((weight) => renderIconMarkup(packId, source, weight, name));
    return `    ${name}: ${JSON.stringify(variants)},`;
  });
  return `import type { IconPack } from "./store";

export default {
  id: "${packId}",
  viewBox: "0 0 ${size} ${size}",
  icons: {
${entries.join("\n")}
  },
} satisfies IconPack;
`;
}

function generateNativeSolar() {
  const sharedSources = Object.fromEntries(names.map((name) => [name, ICON_SOURCES[name].solar]));
  const sources = { ...sharedSources, ...NATIVE_SOLAR_SOURCES };
  const entries = Object.entries(sources).sort(([left], [right]) => left.localeCompare(right)).map(([name, source]) => {
    const variants = packs.solar.weights.map((weight) => {
      const drawing = renderIconMarkup("solar", source, weight, name);
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${packs.solar.size} ${packs.solar.size}">${drawing}</svg>`;
    });
    return `  ${JSON.stringify(name.toLowerCase())}: ${JSON.stringify(variants)}`;
  });
  return `{
${entries.join(",\n")}
}
`;
}

function generateSolarPreview() {
  const drawings = SOLAR_PREVIEW_NAMES.map((name) =>
    renderIconMarkup("solar", name, packs.solar.weights[0]),
  );
  return `${JSON.stringify(drawings, null, 2)}\n`;
}

function generateComponents() {
  return `import { createContext, useContext, useSyncExternalStore, type ReactNode, type SVGProps } from "react";
import { cx } from "./cx";
import { currentIconPack, subscribeIconPack, type IconName } from "./icon-packs/store";

export const IconActive = createContext(false);

export interface IconProps
  extends Omit<SVGProps<SVGSVGElement>, "children" | "dangerouslySetInnerHTML"> {
  active?: boolean;
}

export type Icon = (props: IconProps) => ReactNode;

function icon(name: IconName): Icon {
  return function Icon({ active, className, ...props }) {
    const inherited = useContext(IconActive);
    const isActive = active ?? inherited;
    const pack = useSyncExternalStore(subscribeIconPack, currentIconPack, currentIconPack);
    const [line, bold] = pack.icons[name];
    return (
      <svg
        viewBox={pack.viewBox}
        aria-hidden={props["aria-label"] ? undefined : true}
        role={props["aria-label"] ? "img" : undefined}
        {...props}
        className={cx("icon", className)}
        data-pack={pack.id}
        data-weight={isActive ? "bold" : "line"}
        dangerouslySetInnerHTML={{ __html: isActive ? bold : line }}
      />
    );
  };
}

${names.map((name) => `export const ${name} = /* @__PURE__ */ icon("${name}");`).join("\n")}
`;
}

export function generateIconFiles() {
  const licenses = `Lucide Icons\n\n${packs.lucide.notice}\n\n${packs.solar.notice}\n`;
  return {
    "src/remote-page/design/icons.tsx": generateComponents(),
    "src/remote-page/design/icon-packs/lucide.ts": generatePack("lucide"),
    "src/remote-page/design/icon-packs/solar.ts": generatePack("solar"),
    "native/assets/icon-packs/solar-preview.json": generateSolarPreview(),
    "native/assets/icon-packs/solar.json": generateNativeSolar(),
    "native/assets/icons/LICENSES.txt": licenses,
    "src/remote-page/public/assets/icon-licenses.txt": licenses,
  };
}

if (import.meta.main) {
  const desktopDirectory = join(import.meta.dir, "..");
  for (const [file, source] of Object.entries(generateIconFiles()))
    await Bun.write(join(desktopDirectory, file), source);
  console.log(`${names.length} icons per remote pack, plus the native Solar catalog`);
}
