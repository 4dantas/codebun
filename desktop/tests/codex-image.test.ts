import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildCodexImage,
  CODEX_IMAGE,
  prepareCodexImage,
} from "../src/host/execution/codex-image";

function podmanResponse(code: number, output = "") {
  return {
    code,
    stdout: Buffer.from(output),
    stderr: "",
    timedOut: false,
    truncated: false,
  };
}

test("building the Codex image uses only the bundled recipe and entrypoint", async () => {
  let contextPath = "";
  await buildCodexImage(async (argv, options) => {
    if (argv[1] === "info") return podmanResponse(0, "true");
    if (argv[1] === "image") return podmanResponse(1);
    expect(argv).toEqual(["podman", "build", "--tag", CODEX_IMAGE, "."]);
    contextPath = options!.cwd!;
    const expectedSources = ["Containerfile", "accounts.mjs", "agent.mjs", "commands.mjs", "desktop.mjs", "engines.mjs", "gateway.mjs", "project.mjs"];
    expect((await readdir(contextPath)).sort()).toEqual(expectedSources);
    for (const name of expectedSources) {
      const original = await readFile(
        join(import.meta.dir, "../executor", name),
        "utf8",
      );
      expect(await readFile(join(contextPath, name), "utf8")).toBe(original);
    }
    return podmanResponse(0);
  });
  expect(contextPath).not.toBe("");
  await expect(readdir(contextPath)).rejects.toThrow("ENOENT");
});

test("a prepared image is preserved and the build requires rootless Podman and Codex", async () => {
  expect(() => prepareCodexImage("claude")).toThrow("Codex");
  await expect(
    buildCodexImage(async () => podmanResponse(0, "false")),
  ).rejects.toThrow("Rootless");
  const commands: string[] = [];
  await buildCodexImage(async (argv) => {
    commands.push(argv[1]);
    return podmanResponse(0, "true");
  });
  expect(commands).toEqual(["info", "image"]);
});
