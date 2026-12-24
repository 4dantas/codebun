import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildBudget } from "../src/adapters/process/build-budget";
import { until } from "./helpers";

const onLinux = test.skipIf(process.platform !== "linux");

function budgetFixture() {
  const folder = mkdtempSync(join(tmpdir(), "budget with spaces-"));
  const budget = new BuildBudget(4);
  for (const program of ["cargo", "go", "make", "vitest", "npm", "bun"]) {
    writeFileSync(join(folder, program), [
      "#!/bin/bash",
      'printf "%s\\n" "$CARGO_BUILD_JOBS" "$GOMAXPROCS" "$MAKEFLAGS" "$npm_config_jobs" "$@"',
      'if [[ -n "$HOLD" ]]; then read -r answer; fi',
    ].join("\n"), { mode: 0o700 });
  }
  const environment = budget.environment({ PATH: folder + ":/usr/bin" });
  const start = (args: string[], custom = {}) => Bun.spawn(args, {
    env: { ...environment, ...custom }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const output = async (args: string[], custom = {}) => {
    const child = start(args, custom);
    child.stdin.end();
    const lines = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return lines.trimEnd().split("\n");
  };
  return {
    budget, start, output,
    close() {
      budget.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

onLinux("build launchers preserve arguments, share capacity and release it when work ends", async () => {
  const fixture = budgetFixture();
  const holder = fixture.start(["cargo", "test"], { HOLD: "1" });
  try {
    await until(() => fixture.budget.activeBuilds().has(holder.pid));
    expect(await fixture.output(["cargo", "check", "two words", "$HOME"])).toEqual(["2", "", "", "", "check", "two words", "$HOME"]);
    expect((await fixture.output(["go", "test"]))[1]).toBe("2");
    expect((await fixture.output(["make", "build"]))[2]).toBe("-j2");
    expect((await fixture.output(["make", "-j1"]))[2]).toBe("");
    expect((await fixture.output(["bun", "install"])).slice(4)).toEqual(["install", "--concurrent-scripts=2"]);
    expect((await fixture.output(["bun", "install", "--concurrent-scripts=1"])).slice(4)).toEqual(["install", "--concurrent-scripts=1"]);
    expect((await fixture.output(["npm", "ci"]))[3]).toBe("2");
    expect((await fixture.output(["vitest", "run"])).slice(4)).toEqual(["--maxWorkers=2", "run"]);
    expect((await fixture.output(["cargo", "test"], { CARGO_BUILD_JOBS: "1" }))[0]).toBe("1");
    expect((await fixture.output(["vitest", "run", "--maxWorkers=1"])).slice(4)).toEqual(["run", "--maxWorkers=1"]);
    expect((await fixture.output(["cargo", "--version"]))[0]).toBe("");
    holder.stdin.write("done\n");
    holder.stdin.end();
    await holder.exited;
    expect((await fixture.output(["cargo", "test"]))[0]).toBe("");
  } finally {
    holder.kill();
    await holder.exited;
    fixture.close();
  }
});

onLinux("critical memory pressure delays a new build without blocking simple queries", async () => {
  const fixture = budgetFixture();
  try {
    fixture.budget.setPressure(true);
    const pending = fixture.output(["cargo", "test"]);
    expect((await fixture.output(["cargo", "--version"]))[4]).toBe("--version");
    await Bun.sleep(100);
    expect(fixture.budget.activeBuilds().size).toBe(0);
    fixture.budget.setPressure(false);
    expect((await pending)[4]).toBe("test");
  } finally {
    fixture.close();
  }
});
