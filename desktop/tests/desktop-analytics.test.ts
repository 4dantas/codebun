import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/adapters/storage/store";
import { countOpening } from "../analytics/worker";
import {
  clearLegacyAnalyticsConsent,
  createDesktopAnalytics,
  DesktopAnalytics,
} from "../src/host/services/desktop-analytics";

const endpoint = "https://analytics.example/open";
const schema = readFileSync(new URL("../analytics/schema.sql", import.meta.url), "utf8");
const address = "192.0.2.1";
const headers = { "CF-Connecting-IP": address };

function analyticsConfig(database: Database, allowed = true) {
  return {
    ANALYTICS: {
      prepare: (sql: string) => ({
        async run() {
          database.run(sql);
          return { success: true };
        },
      }),
    },
    VISIT_LIMIT: {
      async limit({ key }: { key: string }) {
        return { success: allowed && key === address };
      },
    },
  };
}

test("old preferences are removed without carrying consent over or affecting other settings", () => {
  const directory = mkdtempSync(join(tmpdir(), "codebun-consent-"));
  const statePath = join(directory, "state.db");
  const previous = new Store(statePath);
  previous.setPreference("analytics:consented-endpoint", endpoint);
  previous.setPreference("locale", "pt");
  previous.close();
  const store = new Store(statePath);
  try {
    clearLegacyAnalyticsConsent(store);
    clearLegacyAnalyticsConsent(store);
    expect(store.preferenceKeys("analytics:")).toEqual([]);
    expect(store.preference("locale")).toBe("pt");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only configured HTTPS destinations without credentials can offer a count", () => {
  expect(createDesktopAnalytics()?.claimPrompt(1)).toBe(true);
  expect(createDesktopAnalytics(endpoint)?.claimPrompt(1)).toBe(true);
  for (const invalid of ["off", "http://localhost", "https://user@example.org", endpoint + "?key=x", endpoint + "#x"])
    expect(createDesktopAnalytics(invalid)).toBeUndefined();
});

test("only an explicit click in the first prompted window sends one empty POST per host", async () => {
  const requests: { url: string; options: RequestInit }[] = [];
  const analytics = new DesktopAnalytics(endpoint, async (url, options) => {
    requests.push({ url, options });
    return new Response(null, { status: 204 });
  });
  await analytics.countOpening(1, true);
  expect(analytics.claimPrompt(1)).toBe(true);
  expect(analytics.claimPrompt(1)).toBe(false);
  expect(analytics.claimPrompt(2)).toBe(false);
  await analytics.countOpening(2, true);
  for (const invalid of [false, "true", 1, {}, undefined])
    await analytics.countOpening(1, invalid);
  expect(requests).toHaveLength(0);
  await Promise.all([analytics.countOpening(1, true), analytics.countOpening(1, true)]);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toEqual({
    url: endpoint,
    options: {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      signal: expect.any(AbortSignal),
    },
  });
});

test("failed submissions do not retry or carry over to the next launch", async () => {
  let attempts = 0;
  const deliver = async () => {
    attempts++;
    throw new Error("offline");
  };
  const first = new DesktopAnalytics(endpoint, deliver);
  first.claimPrompt(1);
  await first.countOpening(1, true);
  await first.countOpening(1, true);
  const second = new DesktopAnalytics(endpoint, deliver);
  expect(second.claimPrompt(1)).toBe(true);
  expect(attempts).toBe(1);
});

test("only aggregate UTC dates and counts survive repeated independent launches", async () => {
  using database = new Database(":memory:");
  database.run(schema);
  database.run(schema);
  const config = analyticsConfig(database);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      request.headers.set("CF-Connecting-IP", address);
      return countOpening(request, config);
    },
  });
  try {
    const sendOpening = async () => {
      const analytics = new DesktopAnalytics(new URL("/open", server.url).href);
      analytics.claimPrompt(1);
      await analytics.countOpening(1, true);
    };
    await Promise.all([sendOpening(), sendOpening()]);
    expect(database.query("SELECT * FROM daily_openings").all()).toEqual([
      { day: new Date().toISOString().slice(0, 10), openings: 2 },
    ]);
  } finally {
    server.stop(true);
  }
});

test("an empty streamed request counts once and a nonempty stream is rejected", async () => {
  using database = new Database(":memory:");
  database.run(schema);
  const config = analyticsConfig(database);
  const streamed = (body: string) => new Request(endpoint, {
    method: "POST",
    headers,
    body: new Blob([body]).stream(),
  });
  expect((await countOpening(streamed(""), config)).status).toBe(204);
  expect((await countOpening(streamed("payload"), config)).status).toBe(400);
  expect(database.query("SELECT openings FROM daily_openings").all()).toEqual([{ openings: 1 }]);
});

test("unconfigured, overloaded and malformed requests never increment the counter", async () => {
  using database = new Database(":memory:");
  database.run(schema);
  const config = analyticsConfig(database);
  const opening = new Request(endpoint, { method: "POST", headers });
  const rejected = async (request: Request, status: number) => {
    expect((await countOpening(request, config)).status).toBe(status);
  };
  await rejected(new Request(endpoint), 405);
  await rejected(new Request(endpoint + "?id=x", opening), 404);
  await rejected(new Request(new URL("/visit", endpoint), opening), 404);
  await rejected(new Request(endpoint, { method: "POST", headers, body: "{}" }), 400);
  await rejected(new Request(endpoint, { method: "POST" }), 503);
  expect((await countOpening(opening, {})).status).toBe(503);
  expect((await countOpening(opening, analyticsConfig(database, false))).status).toBe(429);
  expect(database.query("SELECT * FROM daily_openings").all()).toEqual([]);
  database.run("DROP TABLE daily_openings");
  expect((await countOpening(opening, config)).status).toBe(503);
});
