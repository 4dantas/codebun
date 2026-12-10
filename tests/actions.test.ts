import { expect, test } from "bun:test";
import { parseActions, readActions } from "../src/adapters/workspace/actions";

test("parses argv and shell-string commands and resolves the run lists", () => {
  const parsed = parseActions(
    JSON.stringify({
      actions: {
        setup: { command: ["bun", "install"], description: "Install" },
        dev: { command: "bun run dev" },
      },
      runOnWorktreeCreate: ["setup"],
      runOnFinish: ["dev"],
    }),
  );
  expect(parsed.actions).toEqual([
    { name: "setup", command: ["bun", "install"], description: "Install" },
    { name: "dev", command: ["sh", "-c", "bun run dev"], description: "bun run dev" },
  ]);
  expect(parsed.runOnWorktreeCreate[0]?.name).toBe("setup");
  expect(parsed.runOnFinish[0]?.name).toBe("dev");
});

test("rejects invalid files with a readable reason; a missing file declares nothing", async () => {
  expect(() => parseActions("{")).toThrow();
  expect(() => parseActions('{"runOnFinish":["nope"]}')).toThrow('unknown action "nope"');
  for (const command of ['""', '"  "', "[]", '[""]', "[1]", "null"])
    expect(() => parseActions(`{"actions":{"a":{"command":${command}}}}`)).toThrow("actions.a");
  expect(() => parseActions('{"actions":{"-a":{"command":"x"}}}')).toThrow("invalid name");
  expect((await readActions("/nonexistent")).actions).toEqual([]);
});
