import { expect, test } from "bun:test";
import { readAiSession } from "./ai";

test("obsolete or corrupt dispatch references cannot offer an unrelated session", () => {
  for (const saved of [
    undefined,
    "{",
    "null",
    "{}",
    JSON.stringify({
      id: "s",
      action: "other",
      root: "/repo",
      requestedAt: "today",
    }),
  ])
    expect(readAiSession(saved, "/repo")).toBeUndefined();
  const session = {
    id: "s",
    action: "prepare",
    root: "/repo",
    requestedAt: "2026-11-11T13:00:00Z",
  } as const;
  expect(readAiSession(JSON.stringify(session), "/other")).toBeUndefined();
  expect(readAiSession(JSON.stringify(session), "/repo")).toEqual(session);
});
