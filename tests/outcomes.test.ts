import { expect, test } from "bun:test";
import type { Finding } from "../src/domain/review-findings";
import type { Task } from "../src/domain/types";
import {
  checkOutput,
  classifyOutcome,
  nextTier,
  outcomeStats,
  weakenedChecks,
  verification,
  type ToolRecord,
} from "../src/domain/models/outcomes";

const now = "2026-11-19T00:00:00Z";
const task = (extra: Partial<Task> = {}) =>
  ({ id: "t1", engine: "codex", state: "completed", editing: true, result: "Done, all good.", ...extra }) as Task;
const finding = (severity: Finding["severity"], state: Finding["state"]): Finding => ({
  id: Math.random().toString(),
  severity,
  file: "a.ts",
  title: "x",
  explanation: "y",
  state,
});
const edit: ToolRecord = { id: "e", kind: "edit", state: "completed" };
const run = (id: string, target: string, state = "completed", detail?: string): ToolRecord => ({
  id,
  kind: "run",
  target,
  state,
  detail,
});

test("checkOutput: empty, refusal, repetition, fences", () => {
  expect(checkOutput("   ")).toEqual({ ok: false, reason: "empty answer" });
  expect(checkOutput(undefined).ok).toBe(false);
  expect(checkOutput("I can't help with that.").ok).toBe(false);
  expect(checkOutput("Não posso ajudar com isso.").ok).toBe(false);
  expect(checkOutput(Array(5).fill("same line here").join("\n")).ok).toBe(false);
  expect(checkOutput("a\n```ts\ncode").ok).toBe(false);
  expect(checkOutput("Fixed. ```ts\nx\n```".replace("Fixed. ", "Fixed.\n")).ok).toBe(true);
  expect(checkOutput(Array(4).fill("same line here").join("\n")).ok).toBe(true);
  expect(checkOutput(Array(8).fill("}").join("\n")).ok).toBe(true);
  expect(checkOutput("Done. Earlier I said I can't help, but then I could.").ok).toBe(true);
});

test("verification: dedupes by id, uses the last state", () => {
  const tools = [edit, run("r", "bun test", "running"), run("r", "bun test", "completed")];
  expect(verification(tools)).toEqual({ command: "bun test", passed: true });
  expect(verification([run("r", "bun test", "running")])).toBeUndefined();
});

test("verification: a verifier before the last edit is ignored", () => {
  expect(verification([run("r", "bun test"), edit])).toBeUndefined();
  expect(verification([edit, run("r", "bun test")])?.passed).toBe(true);
  expect(verification([run("a", "tsc"), run("b", "eslint .")])?.command).toBe("eslint .");
  expect(verification([edit, run("a", "ls -la")])).toBeUndefined();
});

test("verification: the state decides, never the output text", () => {
  expect(verification([run("r", "bun test", "failed")])?.passed).toBe(false);
  expect(verification([run("r", "bun test", "completed", "(pass) handles exit code 1")])?.passed).toBe(true);
});

test("verification: only a verifier where a command starts", () => {
  expect(verification([run("r", "echo bun test")])).toBeUndefined();
  expect(verification([run("r", 'echo "bun test"')])).toBeUndefined();
  expect(verification([run("r", "bun test || true")])).toBeUndefined();
  expect(verification([run("r", "bun test 2>&1 | tail -5")])).toBeUndefined();
  expect(verification([run("r", "bun test && echo ok")])?.passed).toBe(true);
  for (const masked of ["bun test; true", "bun test && echo ok || true", "bun test && echo ok | cat", "bun test …", 'echo "example: (bun test)"'])
    expect(verification([run("r", masked)])).toBeUndefined();
  expect(verification([run("r", "cat eslint.config.js tsconfig.json")])).toBeUndefined();
  for (const command of [
    "/bin/bash -lc 'export PATH=\"$HOME/.bun/bin:$PATH\" && bun test tests/a.test.ts'",
    "export PATH=x && time flock -w 540 /tmp/suite.lock bun test --env-file=.env.test",
    "systemd-run --user --scope -q -p MemoryMax=3G -p MemorySwapMax=0 timeout 300 bun run typecheck",
    "cd desktop && bun run test tests/host.test.ts",
    "CI=1 npx tsc --noEmit",
  ])
    expect(verification([run("r", command)])?.passed).toBe(true);
});

test("verification: a test started before an edit finished does not count", () => {
  const editStart: ToolRecord = { id: "e", kind: "edit", state: "running" };
  expect(verification([editStart, run("r", "bun test"), edit])).toBeUndefined();
});

test("taint: removing test lines is tainted, adding is not", () => {
  const removal = "diff --git a/tests/a.test.ts b/tests/a.test.ts\n--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@\n-expect(x).toBe(1);\n+expect(x).toBe(2);\n";
  const addition = "diff --git a/tests/a.test.ts b/tests/a.test.ts\n--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@\n+test('n', () => {});\n-\n";
  expect(weakenedChecks(removal)).toEqual(["edited-tests"]);
  expect(weakenedChecks(addition)).toEqual([]);
  expect(weakenedChecks(undefined)).toEqual([]);
});

test("taint: deleting a whole test file is tainted", () => {
  const patch = "diff --git a/tests/x.ts b/tests/x.ts\ndeleted file mode 100644\n--- a/tests/x.ts\n+++ /dev/null\n@@\n-test('x', () => {});\n";
  expect(weakenedChecks(patch)).toEqual(["edited-tests"]);
});

test("taint: skipped tests", () => {
  const patch = "--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@\n+test.skip('n', () => {});\n";
  expect(weakenedChecks(patch)).toEqual(["skipped-tests"]);
  expect(weakenedChecks("--- a/src/a.ts\n+++ b/src/a.ts\n+it.skip(1)\n")).toEqual([]);
});

test("taint: verifier config", () => {
  expect(weakenedChecks("--- a/tsconfig.json\n+++ b/tsconfig.json\n@@\n+x\n")).toEqual(["edited-verifier-config"]);
  expect(weakenedChecks("--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n+x\n")).toEqual(["edited-verifier-config"]);
  expect(weakenedChecks('--- a/package.json\n+++ b/package.json\n@@\n-  "test": "bun test",\n+  "test": "true",\n')).toEqual([
    "edited-verifier-config",
  ]);
  expect(weakenedChecks('--- a/package.json\n+++ b/package.json\n@@\n+  "dependencies": {}\n')).toEqual([]);
});

test("classify: replaced, failed, cancelled", () => {
  expect(classifyOutcome({ task: task({ escalatedTo: "t2" }), now }).verdict).toBe("failure");
  expect(classifyOutcome({ task: task(), retried: true, now }).reason).toBe("replaced by a retry/escalation");
  expect(classifyOutcome({ task: task({ state: "failed" }), now }).verdict).toBe("failure");
  expect(classifyOutcome({ task: task({ state: "unknown" }), now }).verdict).toBe("failure");
  expect(classifyOutcome({ task: task({ state: "cancelled", error: "timeout" }), now }).verdict).toBe("failure");
  expect(classifyOutcome({ task: task({ state: "cancelled" }), now }).verdict).toBe("unverified");
});

test("classify: broken answer", () => {
  const outcome = classifyOutcome({ task: task({ result: "" }), tools: [edit, run("r", "bun test")], now });
  expect(outcome).toEqual({ verdict: "failure", reason: "empty answer", evaluatedAt: now });
});

test("classify: edit task", () => {
  const ok = [edit, run("r", "bun test")];
  const success = classifyOutcome({ task: task(), tools: ok, now });
  expect(success.verdict).toBe("success");
  expect(success.verifier).toEqual({ command: "bun test", passed: true });
  expect(classifyOutcome({ task: task(), tools: [edit, run("r", "bun test", "failed")], now }).verdict).toBe("failure");
  expect(classifyOutcome({ task: task(), tools: [edit], now }).verdict).toBe("unverified");
  expect(classifyOutcome({ task: task(), tools: ok, findings: [finding("bug", "open")], now }).reason).toBe(
    "review found 1 bug/security findings",
  );
  expect(classifyOutcome({ task: task(), tools: ok, findings: [finding("bug", "invalid")], now }).verdict).toBe("success");
  expect(classifyOutcome({ task: task(), tools: [edit], findings: [], now }).reason).toBe("clean review");
  expect(classifyOutcome({ task: task(), tools: [edit], findings: [finding("warning", "open")], now }).verdict).toBe("unverified");
});

test("classify: tainted", () => {
  const patch = "--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n-expect(1)\n";
  const changeSet = { patch } as Task["changeSet"];
  const outcome = classifyOutcome({ task: task({ changeSet }), tools: [edit, run("r", "bun test")], now });
  expect(outcome.verdict).toBe("tainted");
  expect(outcome.taint).toEqual(["edited-tests"]);
});

test("classify: review task", () => {
  const review = (...states: Finding["state"][]) =>
    task({ editing: false, review: { reviewTarget: "x", findings: states.map((s) => finding("warning", s)) } });
  expect(classifyOutcome({ task: review("fixed", "fixing", "invalid"), now }).verdict).toBe("success");
  expect(classifyOutcome({ task: review("fixed", "invalid", "invalid"), now }).verdict).toBe("failure");
  expect(classifyOutcome({ task: review("open", "open"), now }).verdict).toBe("unverified");
  const second = review("fixed");
  second.review!.carriedFindingIds = [second.review!.findings[0]!.id];
  expect(classifyOutcome({ task: second, now }).verdict).toBe("unverified");
  expect(classifyOutcome({ task: task({ editing: false }), now }).verdict).toBe("unverified");
});

test("outcomeStats counts only success/failure of the kind with a model", () => {
  const make = (extra: Partial<Task>) => task({ task: "implement", model: "gpt-5", ...extra });
  const outcome = (verdict: "success" | "failure" | "tainted" | "unverified") => ({ verdict, reason: "", evaluatedAt: now });
  const stats = outcomeStats(
    [
      make({ outcome: outcome("success") }),
      make({ outcome: outcome("failure") }),
      make({ outcome: outcome("tainted") }),
      make({ outcome: outcome("unverified") }),
      make({ outcome: outcome("success"), model: undefined }),
      make({ outcome: outcome("success"), task: "review" }),
      make({}),
    ],
    "implement",
  );
  expect(stats).toEqual({ "codex:gpt-5": { success: 1, failure: 1 } });
});

test("nextTier: escalates only on cheap failure evidence", () => {
  const failure = { verdict: "failure" as const, reason: "x", evaluatedAt: now };
  const base = task({ task: "implement", routeTier: "fast", state: "failed" });
  expect(nextTier(base, failure, 0)).toBe("balanced");
  expect(nextTier({ ...base, routeTier: "balanced" }, failure, 1)).toBe("strong");
  expect(nextTier({ ...base, routeTier: "balanced" }, failure, 2)).toBeUndefined();
  expect(nextTier({ ...base, routeTier: "strong" }, failure, 0)).toBeUndefined();
  expect(nextTier(base, failure, 3)).toBeUndefined();
  expect(nextTier({ ...base, routeTier: undefined }, failure, 0)).toBeUndefined();
  expect(nextTier({ ...base, task: undefined }, failure, 0)).toBeUndefined();
  expect(nextTier(base, { ...failure, verdict: "success" }, 0)).toBeUndefined();
  expect(nextTier({ ...base, review: { reviewTarget: "x", findings: [] } }, failure, 0)).toBeUndefined();
  const completed = task({ task: "implement", routeTier: "fast" });
  expect(nextTier(completed, { ...failure, reason: "review found 1 bug/security findings" }, 0)).toBeUndefined();
  expect(nextTier(completed, { ...failure, verifier: { command: "bun test", passed: false } }, 0)).toBe("balanced");
  expect(nextTier(task({ task: "docs", routeTier: "fast", result: "" }), failure, 0)).toBe("balanced");
});
