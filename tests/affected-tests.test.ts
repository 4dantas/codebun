import { expect, test } from "bun:test";
import { affectedTests } from "../scripts/affected-tests";

test("fast feedback includes transitive consumers and falls back for changes outside the graph", () => {
  const selected = affectedTests(["src/adapters/insights/orchestration.ts"]);
  expect(selected).toContain("tests/insights.test.ts");
  expect(selected).toContain("tests/clean-code-guards.test.ts");
  expect(selected).toContain("tests/legacy-guards.test.ts");
  expect(affectedTests(["src/application/delegation.ts", "bun.lock"])).toEqual(
    [],
  );
  expect(affectedTests(["src/deleted.ts"])).toEqual([]);
});
