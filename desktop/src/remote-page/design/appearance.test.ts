import { expect, test } from "bun:test";

const browser = `
  import { strict as assert } from "node:assert";
  import { defaultThemeId, themeById } from "../../contracts/themes.ts";
  const storageKey = "codebun.appearance";
  const saved = new Map();
  const styles = new Map();
  const classes = new Set();
  const assertThemeColors = (themeId) => {
    for (const [name, color] of Object.entries(themeById(themeId).colors))
      assert.equal(styles.get(\`--color-\${name}\`), color);
  };
  let themeWrites = 0;
  let focused = true;
  const motion = Object.assign(new EventTarget(), { matches: false });
  const root = {
    dataset: {},
    style: {
      setProperty: (name, color) => { themeWrites++; styles.set(name, color); },
      removeProperty: (name) => { themeWrites++; styles.delete(name); },
    },
    classList: { toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name) },
  };
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    documentElement: root, hasFocus: () => focused, hidden: false,
  });
  globalThis.localStorage = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, stored) => saved.set(key, stored),
  };
  globalThis.matchMedia = (query) => {
    assert.equal(query, "(prefers-reduced-motion: reduce)");
    return motion;
  };
`;

function verifyAppearanceInBrowser(script: string) {
  const child = Bun.spawnSync([process.execPath, "--eval", browser + script], {
    cwd: import.meta.dir,
  });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
}

test("first paint applies every default theme color without saved preferences", () => {
  verifyAppearanceInBrowser(`
    await import("./appearance.ts");
    assertThemeColors(defaultThemeId);
  `);
});

test("first paint reads the theme from the old appearance object", () => {
  verifyAppearanceInBrowser(`
    saved.set(storageKey, JSON.stringify({
      theme: "dracula", style: "glass", uiSize: 16, reduceMotion: true,
    }));
    await import("./appearance.ts");
    assert.equal(root.dataset.theme, "dark");
    assert.equal(root.style.colorScheme, "dark");
    assert.equal(styles.get("--color-app"), "#282a36");
    assert.equal(root.dataset.style, undefined);
    assert.equal(styles.has("--ui-scale"), false);
    assert.equal(classes.has("still"), false);
  `);
});

test("first paint reads a stored theme ID and falls back for invalid storage", () => {
  verifyAppearanceInBrowser(`
    saved.set(storageKey, JSON.stringify("codebun-light"));
    await import("./appearance.ts");
    assert.equal(root.dataset.theme, "light");
    assert.equal(root.style.colorScheme, "light");
    assert.equal(classes.has("dark"), false);
    assert.equal(styles.get("--color-surface"), "#ffffff");
  `);
  verifyAppearanceInBrowser(`
    saved.set(storageKey, "{");
    await import("./appearance.ts");
    assert.equal(root.dataset.theme, "dark");
    assert.equal(classes.has("dark"), true);
    assertThemeColors(defaultThemeId);
  `);
});

test("focus and visibility pause indicators independently of system motion changes", () => {
  verifyAppearanceInBrowser(`
    motion.matches = true;
    await import("./appearance.ts");
    const initialThemeWrites = themeWrites;
    assert.equal(classes.has("still"), true);
    assert.equal(classes.has("window-inactive"), false);
    focused = false;
    window.dispatchEvent(new Event("blur"));
    assert.equal(classes.has("window-inactive"), true);
    motion.matches = false;
    motion.dispatchEvent(new Event("change"));
    assert.equal(classes.has("still"), false);
    assert.equal(classes.has("window-inactive"), true);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    assert.equal(classes.has("window-inactive"), false);
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(classes.has("window-inactive"), true);
    assert.equal(themeWrites, initialThemeWrites);
  `);
});

test("theme snapshots replace the cached theme on boot and follow host theme changes", () => {
  verifyAppearanceInBrowser(`
    import { mock } from "bun:test";
    import { events } from "../host/bridge.ts";
    const bus = events();
    mock.module("../host/bridge.ts", () => ({
      connect: async () => ({
        on: bus.on,
        call: async () => ({
          snapshot: { version: "test", locale: "pt", themes: { active: "codebun", installed: ["dracula"] } },
          transcript: { rows: [] },
        }),
      }),
    }));
    saved.set(storageKey, JSON.stringify({ theme: "dracula" }));
    const { boot } = await import("../host/store.ts");
    assert.equal(styles.get("--color-app"), "#282a36");

    await boot();
    assertThemeColors(defaultThemeId);
    assert.equal(JSON.parse(saved.get(storageKey)), "codebun");

    const emitTheme = (active, installed) => bus.emit("snapshot", { themes: { active, installed } });
    emitTheme("dracula", ["dracula"]);
    assert.equal(styles.get("--color-app"), "#282a36");
    assert.equal(JSON.parse(saved.get(storageKey)), "dracula");

    const draculaThemeWrites = themeWrites;
    emitTheme("dracula", ["dracula"]);
    emitTheme("unknown", []);
    bus.emit("snapshot", { themes: null });
    assert.equal(themeWrites, draculaThemeWrites);
    assert.equal(JSON.parse(saved.get(storageKey)), "dracula");

    emitTheme("codebun", []);
    assertThemeColors(defaultThemeId);
    assert.equal(JSON.parse(saved.get(storageKey)), "codebun");

    emitTheme("codebun-light", []);
    assert.equal(root.dataset.theme, "light");
    assert.equal(root.style.colorScheme, "light");
    assert.equal(classes.has("dark"), false);
    assert.equal(styles.get("--color-surface"), "#ffffff");
    assert.equal(JSON.parse(saved.get(storageKey)), "codebun-light");
  `);
});

test("host appearance follows the selected icon pack and restores the default", () => {
  verifyAppearanceInBrowser(`
    import { once } from "node:events";
    import { defaultIconPackId } from "../../contracts/extensions.ts";
    import { currentIconPack, subscribeIconPack } from "./icon-packs/store.ts";
    const { followHostAppearance } = await import("./appearance.ts");
    const events = new EventTarget();
    const unsubscribe = subscribeIconPack(() => events.dispatchEvent(new Event("change")));
    const packChanged = once(events, "change", { signal: AbortSignal.timeout(1000) });
    followHostAppearance({ iconPacks: { active: "solar" } });
    await packChanged;
    assert.equal(currentIconPack().id, "solar");
    followHostAppearance(undefined);
    assert.equal(currentIconPack().id, defaultIconPackId);
    unsubscribe();
  `);
});
