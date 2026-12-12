import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { generateIconFiles, roundSolarDecimals } from "../../../scripts/icons";
import solar from "./icon-packs/solar";
import { ArrowUp, IconActive } from "./icons";
import { currentIconPack, selectIconPack, subscribeIconPack } from "./icon-packs/store";

test("the phone icon packs, native Solar assets and attribution match `bun run icons`", async () => {
  for (const [file, source] of Object.entries(generateIconFiles())) {
    expect(await Bun.file(`${import.meta.dir}/../../../${file}`).text(), file).toBe(source);
  }
});

test("the native Solar pack reuses shared drawings and supplies both weights for native controls", () => {
  const files = generateIconFiles();
  const drawings = JSON.parse(files["native/assets/icon-packs/solar.json"]) as Record<string, [string, string]>;
  for (const [name, [normal, active]] of Object.entries(solar.icons)) {
    const wrapSvg = (drawing: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${solar.viewBox}">${drawing}</svg>`;
    expect(drawings[name.toLowerCase()]).toEqual([wrapSvg(normal), wrapSvg(active)]);
  }
  for (const name of ["panelleft", "search", "star", "squareterminal"]) {
    const [normal, active] = drawings[name]!;
    expect(normal).toContain('stroke="currentColor"');
    expect(active).not.toBe(normal);
  }
  expect(files["native/assets/icons/LICENSES.txt"]).toContain("CC BY 4.0");
});

test("an icon is decorative and line-drawn; active, by prop or by context, it is the bold drawing", () => {
  const line = renderToStaticMarkup(createElement(ArrowUp, { className: "size-3" }));
  expect(line).toStartWith(
    '<svg viewBox="0 0 24 24" aria-hidden="true" class="icon size-3" data-pack="lucide" data-weight="line">',
  );
  expect(line).toContain('stroke="currentColor"');
  const bold = renderToStaticMarkup(createElement(ArrowUp, { className: "size-3", active: true }));
  expect(bold).toContain('data-weight="bold"');
  expect(bold).not.toBe(line.replace('data-weight="line"', 'data-weight="bold"'));
  expect(renderToStaticMarkup(createElement(IconActive, { value: true }, createElement(ArrowUp, { className: "size-3" })))).toBe(bold);
  const named = createElement(ArrowUp, { active: false, "aria-label": "Up" });
  const markup = renderToStaticMarkup(createElement(IconActive, { value: true }, named));
  expect(markup).toContain('data-weight="line"');
  expect(markup).toContain('role="img"');
  expect(markup).not.toContain("aria-hidden");
});

test("the same component follows pack changes, and a pending load cannot undo deactivation", async () => {
  const changes: string[] = [];
  const unsubscribe = subscribeIconPack(() => changes.push(currentIconPack().id));
  try {
    const pending = selectIconPack("solar");
    await selectIconPack("lucide");
    await pending;
    expect(changes).toEqual([]);

    await selectIconPack("solar");
    const solar = renderToStaticMarkup(createElement(ArrowUp));
    expect(solar).toContain('viewBox="0 0 24 24"');
    expect(solar).toContain('data-pack="solar"');
    expect(solar).toContain('stroke="currentColor"');

    await selectIconPack("lucide");
    expect(renderToStaticMarkup(createElement(ArrowUp))).toContain('data-pack="lucide"');
    expect(changes).toEqual(["solar", "lucide"]);
  } finally {
    unsubscribe();
    await selectIconPack("lucide");
  }
});

test("rounding keeps path syntax: glued numbers and arc flags are left alone", () => {
  expect(roundSolarDecimals("M3.17157 4.1716L-0.99999-.00401A1 1 0 0020.8284.5")).toBe("M3.17 4.17L-1-0A1 1 0 0020.8284.5");
  expect(roundSolarDecimals("1.5.12345 01.523 12.5 .25")).toBe("1.5.12345 01.523 12.5 .25");
});
