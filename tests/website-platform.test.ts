import { expect, test } from "bun:test";
import {
  desktopPlatform,
  suggestedPlatform,
  type BrowserPlatform,
} from "../website/src/platform";
import { packages } from "../website/src/locales/en/downloads";

function browser(platform: string, userAgent = ""): BrowserPlatform {
  return { platform, userAgent, maxTouchPoints: 0 };
}

function withHints(platform: string, architecture: string, bitness: string) {
  return {
    ...browser(""),
    userAgentData: {
      platform,
      mobile: false,
      getHighEntropyValues: async () => ({ architecture, bitness }),
    },
  };
}

test("desktop platforms use hints when available and fall back to browser signals", async () => {
  expect(desktopPlatform(browser("Win32"))).toBe("windows");
  expect(desktopPlatform(browser("MacIntel"))).toBe("macos");
  expect(desktopPlatform(browser("Linux x86_64"))).toBe("linux");
  expect(desktopPlatform(browser("", "Windows NT 10.0; Win64; x64"))).toBe(
    "windows",
  );
  expect(await suggestedPlatform(withHints("macOS", "arm", "64"))).toBe(
    "macos",
  );
  expect(await suggestedPlatform(withHints("Windows", "x86", "64"))).toBe(
    "windows",
  );
  expect(await suggestedPlatform(withHints("Linux", "x86", "64"))).toBe(
    "linux",
  );
  const limited = withHints("Windows", "", "");
  limited.userAgentData.getHighEntropyValues = async () => {
    throw new Error("Unavailable");
  };
  expect(await suggestedPlatform(limited)).toBe("windows");
});

test("mobile, unknown and incompatible machines keep the desktop choice open", async () => {
  const manualChoices = [
    browser("iPhone"),
    browser("Linux armv8l", "Android"),
    browser("Linux x86_64", "CrOS x86_64"),
    browser("Linux aarch64"),
    browser("FreeBSD"),
    { ...browser("MacIntel"), maxTouchPoints: 5 },
    withHints("macOS", "x86", "64"),
    withHints("Windows", "arm", "64"),
    withHints("Linux", "x86", "32"),
  ];
  for (const device of manualChoices)
    expect(await suggestedPlatform(device)).toBeUndefined();
});

test("desktop download names match the release workflow", async () => {
  const release = await Bun.file(
    new URL("../.github/workflows/release.yml", import.meta.url),
  ).text();
  const desktopBuild = await Bun.file(
    new URL("../.github/workflows/desktop-build.yml", import.meta.url),
  ).text();
  for (const target of packages) {
    expect(release).toContain(target.archive);
    if (target.platform === "linux")
      expect(release).toContain("tar -czf " + target.archive);
    else expect(desktopBuild).toContain("archive: " + target.archive);
  }
});
