import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { LiveChrome } from "../src/host/live/chrome";
import { findChrome } from "../src/host/live/chrome-installations";

const TEST_TIMEOUT_MS = 60_000;
const EXIT_DEADLINE_MS = 10_000;
const EXIT_POLL_MS = 50;

let server: ReturnType<typeof Bun.serve>;
const openBrowsers: LiveChrome[] = [];

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response("<title>local page</title><input autofocus>", {
        headers: { "content-type": "text/html" },
      }),
  });
});
afterEach(() => {
  for (const chrome of openBrowsers.splice(0)) chrome.close();
});
afterAll(() => server.stop(true));

async function launchBrowser() {
  const chrome = await LiveChrome.launch();
  openBrowsers.push(chrome);
  return chrome;
}

async function evaluate(chrome: LiveChrome, expression: string) {
  const { result } = await chrome.command("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  return result.value;
}

async function openLocalPage(chrome: LiveChrome) {
  await chrome.command("Page.navigate", { url: server.url.href });
  await until(async () => (await evaluate(chrome, "document.title")) === "local page");
}

async function until(isDone: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + EXIT_DEADLINE_MS;
  while (!(await isDone())) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(EXIT_POLL_MS);
  }
}

function profileOf(chrome: LiveChrome): string {
  return (chrome as any).profileDirectory;
}

function processCommandLines(profile: string) {
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .flatMap((processId) => {
      try {
        const commandLine = readFileSync(`/proc/${processId}/cmdline`, "utf8");
        return commandLine.includes(profile) ? [commandLine] : [];
      } catch {
        return [];
      }
    });
}

describe.skipIf(!findChrome())("LiveChrome with a real browser", () => {
  test(
    "serves a local page at the fixed viewport with focus and captures jpeg",
    async () => {
      const chrome = await launchBrowser();
      await openLocalPage(chrome);
      expect(
        await evaluate(chrome, "[innerWidth, innerHeight, devicePixelRatio, document.hasFocus()]"),
      ).toEqual([1024, 640, 1, true]);
      const { data } = await chrome.command("Page.captureScreenshot", { format: "jpeg" });
      expect([...Buffer.from(data, "base64").subarray(0, 2)]).toEqual([0xff, 0xd8]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "keeps storage isolated between browsers and never opens a DevTools port",
    async () => {
      const [first, second] = [await launchBrowser(), await launchBrowser()];
      expect(profileOf(first)).not.toBe(profileOf(second));
      await openLocalPage(first);
      await openLocalPage(second);
      await evaluate(first, "localStorage.setItem('owner', 'first'); document.cookie = 'owner=first'");
      expect(await evaluate(second, "[localStorage.getItem('owner'), document.cookie]")).toEqual([null, ""]);
      expect(existsSync(`${profileOf(first)}/DevToolsActivePort`)).toBe(false);
      if (process.platform === "linux") {
        const commandLines = processCommandLines(profileOf(first));
        expect(commandLines.length).toBeGreaterThan(0);
        expect(commandLines.join("\n")).not.toMatch(/--remote-debugging-port|--no-sandbox/);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "close rejects pending commands, ends every process and removes the profile",
    async () => {
      const chrome = await launchBrowser();
      const profile = profileOf(chrome);
      const pending = evaluate(chrome, "new Promise(() => {})");
      chrome.close();
      chrome.close();
      expect(chrome.closed).toBe(true);
      await expect(pending).rejects.toThrow("Chrome closed");
      await expect(chrome.command("Page.enable")).rejects.toThrow("Chrome closed");
      await until(() => !existsSync(profile));
      if (process.platform === "linux") await until(() => processCommandLines(profile).length === 0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "notices a browser that dies on its own and cleans up",
    async () => {
      const chrome = await launchBrowser();
      const profile = profileOf(chrome);
      process.kill((chrome as any).child.pid, "SIGKILL");
      await until(() => chrome.closed && !existsSync(profile));
      if (process.platform === "linux") await until(() => processCommandLines(profile).length === 0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "closes when its page goes away",
    async () => {
      const chrome = await launchBrowser();
      await chrome.command("Page.close").catch(() => {});
      await until(() => chrome.closed);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "dismisses page dialogs without approving confirmations",
    async () => {
      const chrome = await launchBrowser();
      expect(await evaluate(chrome, "confirm('Proceed?')")).toBe(false);
      expect(await evaluate(chrome, "document.readyState")).toBe("complete");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "reports protocol errors without closing",
    async () => {
      const chrome = await launchBrowser();
      await expect(chrome.command("Nope.nothing")).rejects.toThrow("Nope.nothing:");
      expect(chrome.closed).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "times out a command that never answers and stays usable",
    async () => {
      const chrome = await launchBrowser();
      await expect(evaluate(chrome, "new Promise(() => {})")).rejects.toThrow("Runtime.evaluate: timed out");
      expect(await evaluate(chrome, "1 + 1")).toBe(2);
    },
    TEST_TIMEOUT_MS,
  );
});
