import { createCoordinator } from "../src/composition/local-coordinator";
import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeAdapters, fixture, until } from "./helpers";
import { loadWorkspace } from "../src/adapters/workspace/load";
import { Store } from "../src/adapters/storage/store";
import { runControlOperation } from "../src/adapters/mcp/control-operations";
import {
  decideFinding,
  openFindings,
  parseFindings,
  type Finding,
} from "../src/domain/review-findings";
import { mergeFindings, reviewPrompt } from "../src/application/review";
import { readReviewGuide } from "../src/adapters/workspace/review-guide";

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  id: "f1",
  severity: "bug",
  file: "src/a.ts",
  line: 3,
  title: "Off by one",
  explanation: "The loop skips the last item.",
  state: "open",
  ...overrides,
});

test("parseFindings accepts the JSON the prompt asks for, fenced or bare, and validates every field", () => {
  const reportedFinding = { severity: "security", file: "./src/a.ts", line: 4, title: " Leaks a token ", explanation: "Logged in plain text." };
  expect(parseFindings(JSON.stringify({ findings: [reportedFinding] }))).toEqual([
    { severity: "security", file: "src/a.ts", line: 4, title: "Leaks a token", explanation: "Logged in plain text." },
  ]);
  expect(parseFindings("Here you go:\n```json\n" + JSON.stringify([reportedFinding]) + "\n```")).toHaveLength(1);
  expect(parseFindings('{"findings":[]}')).toEqual([]);
  expect(parseFindings(JSON.stringify({ findings: [{ ...reportedFinding, file: null, line: undefined }] }))![0]!.file).toBe("");
  for (const invalidFinding of [
    { ...reportedFinding, severity: "nit" },
    { ...reportedFinding, title: "" },
    { ...reportedFinding, explanation: 3 },
    { ...reportedFinding, line: 0 },
    { ...reportedFinding, line: 1.5 },
    { ...reportedFinding, file: "/etc/passwd" },
    { ...reportedFinding, file: "../outside.ts" },
    { ...reportedFinding, file: "C:\\x" },
    { ...reportedFinding, file: "a\u0007b" },
  ])
    expect(parseFindings(JSON.stringify({ findings: [invalidFinding] }))).toBeUndefined();
  expect(parseFindings("Looks good to me.")).toBeUndefined();
  expect(parseFindings('{"summary":"fine"}')).toBeUndefined();
});

test("a reply out of format is one text finding and never closes earlier findings", () => {
  const previous = [finding()];
  const merged = mergeFindings(previous, "I could not finish: the diff is too large.");
  expect(merged).toHaveLength(2);
  expect(merged[0]).toEqual(previous[0]!);
  expect(merged[1]).toMatchObject({
    severity: "warning",
    file: "",
    explanation: "I could not finish: the diff is too large.",
    state: "open",
  });
});

test("reviewing again: what is gone is fixed, what stays keeps its decision, the rest is new", () => {
  const previous = [
    finding({ id: "a", title: "Still there", state: "fixing" }),
    finding({ id: "b", title: "Dismissed", state: "invalid" }),
    finding({ id: "c", title: "Was fixed" }),
    finding({ id: "d", title: "Renamed by the reviewer" }),
  ];
  const reply = JSON.stringify({
    findings: [
      { severity: "bug", file: "src/a.ts", line: 9, title: "still  THERE", explanation: "Moved." },
      { severity: "bug", file: "src/a.ts", title: "Dismissed", explanation: "Again." },
      { id: "d", severity: "warning", file: "src/a.ts", title: "Another wording", explanation: "Same issue." },
      { severity: "security", file: "src/b.ts", title: "New one", explanation: "New." },
    ],
  });
  const merged = mergeFindings(previous, reply);
  const findById = (id: string) => merged.find((candidate) => candidate.id === id)!;
  expect(findById("a")).toMatchObject({ state: "open", line: 9 });
  expect(findById("b").state).toBe("invalid");
  expect(findById("c").state).toBe("fixed");
  expect(findById("d")).toMatchObject({ state: "open", title: "Another wording" });
  const newFinding = merged.find((candidate) => candidate.title === "New one")!;
  expect(newFinding.state).toBe("open");
  expect(["a", "b", "c", "d"]).not.toContain(newFinding.id);
  expect(openFindings(merged).map((candidate) => candidate.id).sort()).toEqual(["a", "d", newFinding.id].sort());
});

test("a person fixes or invalidates a finding; a fixed one is closed", () => {
  const list = [finding({ id: "a" }), finding({ id: "b", state: "fixed" })];
  expect(decideFinding(list, "a", "fix")[0]!.state).toBe("fixing");
  expect(decideFinding(list, "a", "invalidate")[0]!.state).toBe("invalid");
  expect(() => decideFinding(list, "b", "fix")).toThrow();
  expect(() => decideFinding(list, "z", "fix")).toThrow();
});

test("REVIEW.md at the root wins over .codebun/REVIEW.md and enters the prompt", async () => {
  const sandbox = await fixture();
  try {
    expect(await readReviewGuide(sandbox.repo)).toBeUndefined();
    await mkdir(join(sandbox.repo, ".codebun"));
    await writeFile(join(sandbox.repo, ".codebun", "REVIEW.md"), "Hidden guide");
    expect(await readReviewGuide(sandbox.repo)).toBe("Hidden guide");
    await writeFile(join(sandbox.repo, "REVIEW.md"), "Ignore generated/");
    const guide = await readReviewGuide(sandbox.repo);
    expect(guide).toBe("Ignore generated/");
    const prompt = reviewPrompt({
      diff: "+x",
      directory: sandbox.repo,
      subject: "s",
      guide,
      previous: [finding({ id: "keep" }), finding({ id: "done", state: "fixed" })],
    });
    expect(prompt).toContain("Ignore generated/");
    expect(prompt).toContain('"id":"keep"');
    expect(prompt).not.toContain('"id":"done"');
  } finally {
    await sandbox.cleanup();
  }
});

async function setup() {
  const sandbox = await fixture();
  const workspace = await loadWorkspace(sandbox.repo);
  const store = new Store(join(sandbox.directory, "state/db"));
  const adapters = fakeAdapters();
  const core = createCoordinator(store, workspace, adapters);
  return { ...sandbox, workspace, store, adapters, core };
}

async function deliver(harness: Awaited<ReturnType<typeof setup>>, content = "delegate output\n") {
  harness.adapters.codex.hold = true;
  const task = await harness.core.spawn(harness.core.main.id, { engine: "codex", prompt: "Edit main.txt", editing: true });
  await until(() => !!harness.adapters.codex.sessions.at(-1)?.wait);
  const session = harness.adapters.codex.sessions.at(-1)!;
  if (content) await writeFile(join(session.options.cwd, "main.txt"), content);
  session.wait!.resolve({ text: "Changed main.txt; bun test → 1 pass.", status: "completed" });
  await until(() => !!harness.core.tasks.find((candidate) => candidate.id === task.id)?.changeSet?.resultCommit);
  return task;
}

const reviewerReply = (findings: unknown[]) => JSON.stringify({ findings });

test("a delivery with changes gets a read-only review on another agent, with its findings in review_changes", async () => {
  const harness = await setup();
  try {
    await writeFile(join(harness.repo, "REVIEW.md"), "Priority: data loss.");
    await mkdir(join(harness.repo, ".codebun"));
    await writeFile(join(harness.repo, ".codebun", "actions.json"), JSON.stringify({
      actions: { verify: { command: "echo delegate-check; exit 4" } },
      runOnFinish: ["verify"],
    }));
    harness.adapters.claude.hold = true;
    const task = await deliver(harness);
    await until(() => !!harness.adapters.claude.sessions[0]?.wait);
    const reviewer = harness.core.latestReview(task.id)!;
    expect(reviewer).toMatchObject({ engine: "claude", editing: false, task: "review", parentId: harness.core.main.id });
    const session = harness.adapters.claude.sessions[0]!;
    expect(session.options.mode).toBe("plan");
    expect(session.prompts[0]).toContain("+delegate output");
    expect(session.prompts[0]).toContain("Priority: data loss.");
    expect(session.prompts[0]).toContain("bun test → 1 pass.");
    const activeReview = await runControlOperation(harness.core, harness.core.main.id, "review_changes", { task_id: task.id });
    expect(activeReview).toMatchObject({ reviewing: true, findings: [], didWorktreeFinishFail: true });
    expect(activeReview).toHaveProperty("worktreeFinishLog", expect.stringContaining("delegate-check"));

    session.wait!.resolve({
      text: reviewerReply([{ severity: "bug", file: "main.txt", line: 1, title: "Lost lines", explanation: "Two lines were dropped." }]),
      status: "completed",
    });
    await until(() => harness.core.latestReview(task.id)!.state === "completed");
    const done = harness.core.latestReview(task.id)!;
    expect(done.review!.findings).toHaveLength(1);
    expect(done.result).toContain("Lost lines");
    const reviewed = harness.core.review(harness.core.main.id, task.id);
    expect(reviewed.reviewing).toBe(false);
    expect(reviewed.findings).toEqual([
      expect.objectContaining({ severity: "bug", file: "main.txt", line: 1, title: "Lost lines", state: "open" }),
    ]);

    const id = done.review!.findings[0]!.id;
    harness.adapters.codex.hold = false;
    const principalPrompts = () => harness.adapters.codex.sessions.flatMap((candidate) => candidate.prompts).join("\n");
    await harness.core.decideReviewFinding(done.id, id, "fix");
    expect(harness.core.latestReview(task.id)!.review!.findings[0]!.state).toBe("fixing");
    await until(() => principalPrompts().includes("Lost lines"));

    const again = await harness.core.requestReview({ taskId: task.id });
    await expect(harness.core.requestReview({ taskId: task.id })).rejects.toThrow();
    await until(() => !!harness.adapters.claude.sessions[1]?.wait);
    expect(harness.adapters.claude.sessions[1]!.prompts[0]).toContain(`"id":"${id}"`);
    harness.adapters.claude.sessions[1]!.wait!.resolve({ text: reviewerReply([]), status: "completed" });
    await until(() => harness.core.tasks.find((candidate) => candidate.id === again.id)!.state === "completed");
    expect(harness.core.latestReview(task.id)!.review!.findings[0]!.state).toBe("fixed");
    expect(harness.core.review(harness.core.main.id, task.id).findings).toEqual([]);
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("no review when the setting is off or the delivery is empty", async () => {
  const harness = await setup();
  try {
    harness.core.setReviewDeliveries(false);
    expect(createCoordinator(harness.store, harness.workspace, harness.adapters).reviewDeliveries).toBe(false);
    const off = await deliver(harness);
    harness.core.setReviewDeliveries(true);
    const empty = await deliver(harness, "");
    await Bun.sleep(50);
    expect(harness.core.latestReview(off.id)).toBeUndefined();
    expect(harness.core.latestReview(empty.id)).toBeUndefined();
    expect(harness.adapters.claude.sessions).toHaveLength(0);
    await expect(harness.core.requestReview({ taskId: empty.id })).rejects.toThrow();
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});

test("a folder's local changes are reviewed on demand; an unstructured reply becomes one finding", async () => {
  const harness = await setup();
  try {
    const rootId = harness.workspace.activeRootId;
    await expect(harness.core.requestReview({ rootId })).rejects.toThrow();
    await writeFile(join(harness.repo, "main.txt"), "local edit\n");
    await writeFile(join(harness.repo, "new.txt"), "untracked\n");
    harness.adapters.claude.hold = true;
    const reviewer = await harness.core.requestReview({ rootId });
    await until(() => !!harness.adapters.claude.sessions[0]?.wait);
    const prompt = harness.adapters.claude.sessions[0]!.prompts[0]!;
    expect(prompt).toContain("+local edit");
    expect(prompt).toContain("+untracked");
    harness.adapters.claude.sessions[0]!.wait!.resolve({ text: "Looks fine overall.", status: "completed" });
    await until(() => harness.core.tasks.find((candidate) => candidate.id === reviewer.id)!.state === "completed");
    const review = harness.core.latestReview("local", rootId)!;
    expect(review.review!.findings).toEqual([
      expect.objectContaining({ severity: "warning", file: "", explanation: "Looks fine overall.", state: "open" }),
    ]);
    await harness.core.decideReviewFinding(review.id, review.review!.findings[0]!.id, "invalidate");
    expect(harness.core.latestReview("local", rootId)!.review!.findings[0]!.state).toBe("invalid");
    await expect(harness.core.decideReviewFinding(review.id, "missing", "fix")).rejects.toThrow();
  } finally {
    await harness.core.shutdown();
    await harness.cleanup();
  }
});
