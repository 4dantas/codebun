import { expect, test } from "bun:test";
import { serializeAgentMcpWrite } from "../src/adapters/mcp/agent-mcp-secrets";
import { withRegistryFile } from "../src/adapters/mcp/registry-files";

test("registry writes wait for the same file and continue after a failure", async () => {
  const release = Promise.withResolvers<void>();
  const writes: string[] = [];
  const first = withRegistryFile("servers", async () => {
    writes.push("first");
    await release.promise;
    throw new Error("write failed");
  });
  const second = withRegistryFile("servers", async () => writes.push("second"));
  await withRegistryFile("skills", async () => writes.push("other file"));
  expect(writes).toEqual(["first", "other file"]);
  release.resolve();
  await expect(first).rejects.toThrow("write failed");
  expect(await second).toBe(3);
  expect(writes).toEqual(["first", "other file", "second"]);
});

test("a server name matching a registry path does not block its own save", async () => {
  const saved = await serializeAgentMcpWrite("servers", () =>
    withRegistryFile("servers", async () => "saved"),
  );
  expect(saved).toBe("saved");
});
