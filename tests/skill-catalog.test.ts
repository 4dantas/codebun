import { afterEach, beforeEach, expect, setSystemTime, spyOn, test, type Mock } from "bun:test";
import { listSkillCatalog } from "../src/adapters/mcp/skill-catalog";

const official = {
  source: "a/b",
  skillId: "one",
  name: "one",
  installs: 3,
  isOfficial: true,
};
const community = { source: "c/d", skillId: "two", name: "two", installs: 1 };

let fetchMock: Mock<typeof fetch>;

function respondWith(body: unknown, status = 200) {
  fetchMock.mockImplementation((async () => Response.json(body, { status })) as unknown as typeof fetch);
}

const requestedUrls = () => fetchMock.mock.calls.map((call) => String(call[0]));

beforeEach(() => {
  fetchMock = spyOn(globalThis, "fetch");
  respondWith({
    skills: [{ ...official, weeklyInstalls: [1], extra: true }, community],
    hasMore: true,
    page: 0,
  });
});

afterEach(() => {
  fetchMock.mockRestore();
  setSystemTime();
});

test("lists a view page, drops unknown fields and sends no credentials", async () => {
  expect(await listSkillCatalog({ view: "trending", page: 1 })).toEqual({
    skills: [{ ...official, weeklyInstalls: [1] }, community],
    page: 1,
    hasMore: true,
  });
  expect(requestedUrls()).toEqual(["https://skills.sh/api/skills/trending/1"]);
  const options = fetchMock.mock.calls[0]![1]!;
  expect(options.credentials).toBe("omit");
  expect(options.headers).toEqual({ accept: "application/json" });
  expect(options.signal).toBeInstanceOf(AbortSignal);
});

test("official filters the all-time page and keeps paginating when nothing matches", async () => {
  expect((await listSkillCatalog({ view: "official", page: 2 })).skills).toEqual([
    { ...official, weeklyInstalls: [1] },
  ]);
  expect(requestedUrls()).toEqual(["https://skills.sh/api/skills/all-time/2"]);
  respondWith({ skills: [community], hasMore: true });
  expect(await listSkillCatalog({ view: "official", page: 3 })).toEqual({
    skills: [],
    page: 3,
    hasMore: true,
  });
});

test("search is encoded, unpaginated and not filtered by view", async () => {
  respondWith({ skills: [community] });
  expect(await listSkillCatalog({ view: "official", query: " a&b ", page: 0 })).toEqual({
    skills: [community],
    page: 0,
    hasMore: false,
  });
  expect((await listSkillCatalog({ view: "hot", query: "a&b", page: 1 })).skills).toEqual([]);
  expect(requestedUrls()).toEqual(["https://skills.sh/api/search?q=a%26b&limit=100"]);
});

test("rejects invalid input before any request", async () => {
  await expect(listSkillCatalog({ view: "hot", page: -1 })).rejects.toThrow();
  await expect(listSkillCatalog({ view: "hot", page: 1.5 })).rejects.toThrow();
  await expect(listSkillCatalog({ view: "new" as "hot", page: 0 })).rejects.toThrow();
  await expect(listSkillCatalog({ view: "hot", page: 0, query: "a" })).rejects.toThrow("2");
  await expect(listSkillCatalog({ view: "hot", page: 0, query: "a".repeat(201) })).rejects.toThrow();
  expect(fetchMock).not.toHaveBeenCalled();
});

test("rejects bad responses without caching them", async () => {
  const input = { view: "hot", page: 4 } as const;
  respondWith({ skills: [{ ...community, installs: "1" }], hasMore: false });
  await expect(listSkillCatalog(input)).rejects.toThrow();
  respondWith({}, 503);
  await expect(listSkillCatalog(input)).rejects.toThrow("503");
  respondWith({ skills: [community], hasMore: false });
  expect((await listSkillCatalog(input)).skills).toEqual([community]);
});

test("serves the cache while fresh, then stale data when the refetch fails", async () => {
  const input = { view: "all-time", page: 5 } as const;
  setSystemTime(new Date("2030-01-01T00:00:00Z"));
  const first = await listSkillCatalog(input);
  first.skills[0]!.name = "mutated by caller";
  expect((await listSkillCatalog(input)).skills[0]!.name).toBe("one");
  expect(fetchMock).toHaveBeenCalledTimes(1);

  respondWith({}, 500);
  expect((await listSkillCatalog({ ...input, refresh: true })).stale).toBe(true);
  setSystemTime(new Date("2030-01-01T00:06:00Z"));
  expect((await listSkillCatalog(input)).stale).toBe(true);

  respondWith({ skills: [community], hasMore: false });
  expect(await listSkillCatalog(input)).toEqual({
    skills: [community],
    page: 5,
    hasMore: false,
  });
});

test("evicts the oldest response past the cache limit", async () => {
  for (let page = 100; page <= 150; page++) await listSkillCatalog({ view: "hot", page });
  fetchMock.mockClear();
  await listSkillCatalog({ view: "hot", page: 150 });
  expect(fetchMock).not.toHaveBeenCalled();
  await listSkillCatalog({ view: "hot", page: 100 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test.each([200, 503])("an older HTTP %i request cannot discard a concurrent refresh", async (status) => {
  const input = { view: "trending", page: status, refresh: true } as const;
  const slow = Promise.withResolvers<Response>();
  fetchMock.mockImplementationOnce((async () => slow.promise) as unknown as typeof fetch);
  const first = listSkillCatalog(input);
  await listSkillCatalog(input);
  slow.resolve(Response.json({ skills: [], hasMore: false }, { status }));
  const older = await first;
  if (status === 503) expect(older.stale).toBe(true);
  expect((await listSkillCatalog({ ...input, refresh: false })).skills).toEqual([
    { ...official, weeklyInstalls: [1] },
    community,
  ]);
});
