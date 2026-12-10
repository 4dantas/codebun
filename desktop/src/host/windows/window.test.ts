import { expect, test } from "bun:test";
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
    workspace: undefined, launchDirectory: "/fixture", welcome: false,
  });
  expect(launchIntent([], { CODEBUN_WORKSPACE: "file:///tmp/A%20B.code-workspace" }).workspace)
    .toBe("/tmp/A B.code-workspace");
});
