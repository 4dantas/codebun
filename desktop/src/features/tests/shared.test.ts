import { expect, test } from "bun:test";
import { commandForSingleTest, type TestCommand } from "./shared";

const bun: TestCommand = { runner: "bun", command: ["bun", "test"] };

test("a single test runs by name in each runner", () => {
  expect(commandForSingleTest(bun, "src/a.test.ts", "adds (1)")).toEqual(["bun", "test", "src/a.test.ts", "-t", "adds \\(1\\)"]);
  expect(commandForSingleTest({ runner: "vitest", command: ["vitest", "run"] }, "a.test.ts", "x")).toEqual(["vitest", "run", "--run", "a.test.ts", "-t", "x"]);
  expect(commandForSingleTest({ runner: "jest", command: ["npm", "run", "test"], separator: true }, "a.test.ts", "x")).toEqual(["npm", "run", "test", "--", "--watch=false", "a.test.ts", "-t", "x"]);
  expect(commandForSingleTest({ runner: "pytest", command: ["python", "-m", "pytest", "-v"] }, "tests/test_a.py", "test_it")).toEqual(["python", "-m", "pytest", "-v", "tests/test_a.py::test_it"]);
  expect(commandForSingleTest({ runner: "cargo", command: ["cargo", "test"] }, "src/a.rs", "adds")).toEqual(["cargo", "test", "adds"]);
  expect(commandForSingleTest({ runner: "go", command: ["go", "test"] }, "pkg/a_test.go", "TestAdd")).toEqual(["go", "test", "./pkg/...", "-run", "^TestAdd$"]);
  expect(commandForSingleTest({ runner: "go", command: ["go", "test"] }, "a_test.go", "TestAdd")).toEqual(["go", "test", "./...", "-run", "^TestAdd$"]);
});

test("a single test refuses names and files that could become flags or escape the project", () => {
  expect(() => commandForSingleTest(bun, "src/a.test.ts", "-x")).toThrow();
  expect(() => commandForSingleTest(bun, "../a.test.ts", "x")).toThrow();
  expect(() => commandForSingleTest(bun, "/etc/a.test.ts", "x")).toThrow();
  expect(() => commandForSingleTest(bun, "a.test.ts", undefined)).toThrow();
  expect(() => commandForSingleTest({ runner: "script", command: ["npm", "run", "test"] }, "a.test.ts", "x")).toThrow();
});
