import { afterEach, expect, spyOn, test } from "bun:test";
import { fetchRepositoryInfo, fetchRepositoryReadme } from "../src/adapters/github/repository";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const repository = {
  description: "  Descrição original <b> ✨ ",
  stargazers_count: 42,
  license: { spdx_id: "MIT", name: "MIT License" },
  pushed_at: "2026-01-02T03:04:05Z",
  owner: { login: "octo", id: 583231, avatar_url: "https://evil.example/avatar.png" },
};

let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
afterEach(() => fetchSpy?.mockRestore());

function serve(respond: (url: string) => Response) {
  const requests: { url: string; init: RequestInit }[] = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return respond(url);
  }) as typeof fetch);
  return requests;
}

const serveRepository = (body: object, avatar: () => Response = () => new Response(PNG)) =>
  serve((url) => (url.startsWith("https://api.github.com/") ? Response.json(body) : avatar()));

test("reads metadata and builds the avatar from the numeric owner id", async () => {
  const requests = serveRepository(repository);
  expect(await fetchRepositoryInfo("octo/Hello.World_1-x")).toEqual({
    description: repository.description,
    stars: 42,
    license: "MIT",
    pushedAt: "2026-01-02T03:04:05Z",
    owner: "octo",
    avatar: `data:image/png;base64,${PNG.toString("base64")}`,
  });
  expect(requests.map((request) => request.url)).toEqual([
    "https://api.github.com/repos/octo/Hello.World_1-x",
    "https://avatars.githubusercontent.com/u/583231?s=64",
  ]);
  for (const { init } of requests) {
    expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(init.headers!)).not.toContain("authorization");
  }
});

test("keeps a JPEG avatar", async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 1]);
  serveRepository(repository, () => new Response(jpeg));
  expect((await fetchRepositoryInfo("octo/repo")).avatar).toBe(`data:image/jpeg;base64,${jpeg.toString("base64")}`);
});

test("treats null metadata as absent and names an unrecognized license", async () => {
  serveRepository({ ...repository, description: null, license: null, pushed_at: null });
  const info = await fetchRepositoryInfo("octo/repo");
  expect([info.description, info.license, info.pushedAt]).toEqual([undefined, undefined, undefined]);
  fetchSpy!.mockRestore();
  serveRepository({ ...repository, license: { spdx_id: "NOASSERTION", name: "Other" } });
  expect((await fetchRepositoryInfo("octo/repo")).license).toBe("Other");
});

test.each([
  ["a failed request", () => new Response("no", { status: 404 })],
  ["a GIF", () => new Response(Buffer.from("GIF89a"))],
  ["an oversized image", () => new Response(Buffer.concat([PNG, Buffer.alloc(64 * 1024)]))],
  [
    "a network error",
    (): Response => {
      throw new TypeError("unexpected redirect");
    },
  ],
])("keeps metadata when the avatar is %s", async (_, avatar) => {
  serveRepository(repository, avatar);
  const info = await fetchRepositoryInfo("octo/repo");
  expect(info.stars).toBe(42);
  expect(info.avatar).toBeUndefined();
});

test.each([
  "",
  "octo",
  "octo/",
  "/repo",
  "octo/..",
  "octo/.",
  "a/b/c",
  "octo/repo?x=1",
  "octo/re po",
  "../repo",
  "octo/repo\n",
  "https://github.com/a/b",
])("rejects %j without fetching", async (source) => {
  const requests = serve(() => new Response());
  await expect(fetchRepositoryInfo(source)).rejects.toThrow("Invalid GitHub repository");
  await expect(fetchRepositoryReadme(source)).rejects.toThrow("Invalid GitHub repository");
  expect(requests).toEqual([]);
});

test("returns the raw README Markdown", async () => {
  const markdown = "# Título\n\n<img src=x> [a](b)\n";
  const requests = serve(() => new Response(markdown));
  expect(await fetchRepositoryReadme("octo/repo")).toBe(markdown);
  expect(requests[0]!.url).toBe("https://api.github.com/repos/octo/repo/readme");
  expect(requests[0]!.init.headers).toMatchObject({ accept: "application/vnd.github.raw+json" });
});

test("rejects oversized and unsuccessful responses", async () => {
  serve(() => new Response("x".repeat(1024 * 1024 + 1)));
  await expect(fetchRepositoryReadme("octo/repo")).rejects.toThrow("exceeds");
  fetchSpy!.mockRestore();
  serve(() => new Response("limited", { status: 403 }));
  await expect(fetchRepositoryInfo("octo/repo")).rejects.toThrow("HTTP 403");
});
