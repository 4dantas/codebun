import type { packages } from "./locales/en/downloads";

export type Platform = (typeof packages)[number]["platform"];

interface Architecture {
  architecture?: string;
  bitness?: string;
}

export interface BrowserPlatform {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  userAgentData?: {
    platform: string;
    mobile: boolean;
    getHighEntropyValues?: (hints: string[]) => Promise<Architecture>;
  };
}

export function desktopPlatform(
  browser: BrowserPlatform,
): Platform | undefined {
  const platform = browser.userAgentData?.platform || browser.platform;
  const identity = platform + " " + browser.userAgent;
  if (
    browser.userAgentData?.mobile ||
    /Android|iPhone|iPad|iPod|Mobile|CrOS|Chrome OS|Windows Phone/i.test(
      identity,
    )
  )
    return;
  if (/Mac/i.test(platform) && browser.maxTouchPoints > 1) return;
  if (/^(Mac|Darwin)/i.test(platform)) return "macos";
  if (/aarch64|arm|i[3-6]86|riscv|ppc|s390/i.test(identity)) return;
  return platform ? platformName(platform) : platformFromUserAgent(identity);
}

function platformName(platform: string): Platform | undefined {
  if (/^Win/i.test(platform)) return "windows";
  if (/^Linux/i.test(platform)) return "linux";
}

function platformFromUserAgent(identity: string): Platform | undefined {
    if (/Windows NT/i.test(identity)) return "windows";
    if (/Macintosh/i.test(identity)) return "macos";
    if (/Linux/i.test(identity)) return "linux";
}

export async function suggestedPlatform(browser: BrowserPlatform) {
  const platform = desktopPlatform(browser);
  const hints = browser.userAgentData;
  if (!platform || !hints?.getHighEntropyValues) return platform;
  try {
    const { architecture, bitness } = await hints.getHighEntropyValues([
      "architecture",
      "bitness",
    ]);
    if (bitness && bitness !== "64") return;
    const expected = platform === "macos" ? "arm" : "x86";
    if (architecture && architecture !== expected) return;
  } catch {
    return platform;
  }
  return platform;
}
