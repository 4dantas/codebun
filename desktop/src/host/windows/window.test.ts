import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { launchIntent, newWindowIntent } from "./window";

test("new windows start at welcome or at the specified workspace", () => {
  expect(newWindowIntent()).toEqual({ workspace: undefined, welcome: true });
  expect(newWindowIntent("/fixture/worktree with spaces")).toEqual({
    workspace: "/fixture/worktree with spaces", welcome: false,
  });
});

test("external openings retain the launch directory and remembered-workspace behavior", () => {
  expect(launchIntent([], {})).toEqual({ workspace: undefined, launchDirectory: undefined, welcome: false });
  expect(launchIntent([], { CODEBUN_LAUNCH_DIR: "/fixture" })).toEqual({
    workspace: undefined, launchDirectory: resolve("/fixture"), welcome: false,
  });
  const workspace = resolve("A B.code-workspace");
  expect(launchIntent([], { CODEBUN_WORKSPACE: pathToFileURL(workspace).href }).workspace).toBe(workspace);
});
