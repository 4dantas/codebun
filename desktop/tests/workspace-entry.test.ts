import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { linuxEntry } from "../scripts/linux-entry";
import { launchIntent, workspaceArgument } from "../src/host/windows/window";
import { until } from "../../tests/helpers";

test("command-line workspace paths keep spaces and file URIs", () => {
  expect(workspaceArgument(["--flag", "/tmp/My project.code-workspace"])).toBe("/tmp/My project.code-workspace");
  const workspace = join(tmpdir(), "My project.code-workspace");
  expect(workspaceArgument([pathToFileURL(workspace).href])).toBe(workspace);
  expect(workspaceArgument(["--flag"])).toBeUndefined();
  expect(launchIntent(["/tmp/new"], { CODEBUN_WORKSPACE: "/tmp/old" }).workspace).toBe(resolve("/tmp/new"));
});

(process.platform === "linux" ? test : test.skip)("user installer stages the named launcher and workspace association inside an explicit temporary prefix", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-install-"));
  const prefix = join(directory, "prefix");
  const build = join(directory, "build/CodeBun");
  const script = resolve(import.meta.dir, "../scripts/install.ts");
  try {
    await mkdir(join(build, "bin"), { recursive: true });
    await writeFile(join(build, "bin/bun"), '#!/bin/sh\nprintf "%s" "$CODEBUN_WORKSPACE" > "$CODEBUN_TEST_REPORT"\n', { mode: 0o755 });
    await mkdir(join(build, "Resources/app/bun"), { recursive: true });
    await writeFile(join(build, "Resources/app/bun/native.js"), "");
    await mkdir(join(build, "Resources/app/native"), { recursive: true });
    await writeFile(join(build, "Resources/app/native/codebun-ui"), "ELF");
    const install = () => Bun.spawn([process.execPath, script, `--prefix=${prefix}`, `--build=${build}`], {
      env: { ...process.env, CODEBUN_STATE_DIR: join(directory, "state") }, stdout: "ignore", stderr: "pipe",
    });
    expect(await install().exited).toBe(0);
    const installed = join(prefix, "share/codebun/desktop");
    expect(existsSync(join(installed, "bin/bun"))).toBe(true);
    expect(readFileSync(join(installed, "codebun"), "utf8")).toContain("export CODEBUN_WORKSPACE");
    expect(readFileSync(join(installed, "codebun"), "utf8")).toContain(`"${installed}/Resources/app/bun/native.js"`);
    expect(readFileSync(join(installed, "Resources/app/native/codebun-ui"), "utf8")).toBe("ELF");
    const cbun = join(prefix, "bin/cbun");
    expect(await realpath(cbun)).toBe(join(installed, "cbun"));
    const project = join(directory, "Project with spaces");
    await mkdir(project);
    for (const [name, args, expected] of [
      ["current", [], `${directory}/.`],
      ["named", ["Project with spaces"], project],
    ] as const) {
      const report = join(directory, name);
      const launch = Bun.spawn(["cbun", ...args], {
        cwd: directory,
        env: { ...process.env, PATH: `${prefix}/bin:${process.env.PATH}`, CODEBUN_TEST_REPORT: report },
      });
      expect(await launch.exited).toBe(0);
      await until(() => existsSync(report) && readFileSync(report, "utf8") === expected);
    }
    const desktopEntry = readFileSync(join(prefix, "share/applications/codebun.desktop"), "utf8");
    expect(desktopEntry).toContain(`Exec="${installed}/codebun" %F`);
    expect(desktopEntry).toContain("MimeType=application/x-code-workspace;");
    expect(desktopEntry).toContain("StartupWMClass=CodeBun");
    expect(readFileSync(join(prefix, "share/mime/packages/codebun.xml"), "utf8")).toContain("*.code-workspace");
    const uninstall = () => Bun.spawn([process.execPath, script, `--prefix=${prefix}`, "--uninstall"], {
      env: { ...process.env, CODEBUN_STATE_DIR: join(directory, "state") }, stdout: "ignore", stderr: "pipe",
    });
    expect(await uninstall().exited).toBe(0);
    expect(existsSync(installed)).toBe(false);
    expect(existsSync(cbun)).toBe(false);
    expect(existsSync(join(prefix, "share/mime/packages/codebun.xml"))).toBe(false);
    await mkdir(join(prefix, "bin"), { recursive: true });
    await writeFile(cbun, "existing command");
    expect(await install().exited).toBe(0);
    expect(await uninstall().exited).toBe(0);
    expect(readFileSync(cbun, "utf8")).toBe("existing command");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

(process.platform === "linux" ? test : test.skip)("entry script without an argument opens the project it was run in, and nothing from the desktop, the install or a new window", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "codebun-entry-")));
  try {
    const install = join(directory, "install");
    const home = join(directory, "home");
    const project = join(home, "work/app");
    for (const path of [join(install, "bin"), join(home, "bin"), join(project, "src/deep"), join(home, "plain")])
      await mkdir(path, { recursive: true });
    await mkdir(join(project, ".git"));
    const report = join(directory, "report");
    await writeFile(join(install, "bin/bun"), `#!/bin/sh\nprintf '%s|%s|%s' "$CODEBUN_WORKSPACE" "$CODEBUN_WELCOME" "$CODEBUN_LAUNCH_DIR" > "${report}"\n`, { mode: 0o755 });
    const launcherPath = join(install, "codebun");
    await writeFile(launcherPath, linuxEntry(install), { mode: 0o755 });
    const run = async (cwd: string, env: Record<string, string> = {}, ...args: string[]) => {
      const child = Bun.spawn([launcherPath, ...args], { cwd, env: { PATH: process.env.PATH!, HOME: home, ...env }, stdout: "ignore", stderr: "ignore" });
      expect(await child.exited).toBe(0);
      return readFileSync(report, "utf8");
    };
    expect(await run(project)).toBe(`||${project}`);
    expect(await run(join(project, "src/deep"))).toBe(`||${join(project, "src/deep")}`);
    expect(await run(home)).toBe("||");
    expect(await run(join(home, "bin"))).toBe("||");
    expect(await run(join(home, "plain"))).toBe(`||${join(home, "plain")}`);
    expect(await run(join(install, "bin"))).toBe("||");
    expect(await run(project, { CODEBUN_WELCOME: "1" })).toBe("|1|");
    expect(await run(project, {}, join(home, "plain"))).toBe(`${join(home, "plain")}||`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
