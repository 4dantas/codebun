import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { namedTool } from "../src/adapters/process/process-name";
import { recognizerCommand } from "../src/adapters/voice/voice";
import { until } from "./helpers";

const root = resolve(import.meta.dir, "..");
const testLinux = process.platform === "linux" ? test : test.skip;
const readProcessFile = (pid: number, file: string) => {
  try { return readFileSync(`/proc/${pid}/${file}`, "utf8"); } catch { return ""; }
};

testLinux("naming from a Worker also names the process leader", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-worker-name-"));
  const worker = join(directory, "worker.ts");
  const entry = join(directory, "entry.ts");
  await writeFile(worker, `
    import { nameProcess } from ${JSON.stringify(join(root, "src/adapters/process/process-name.ts"))};
    await nameProcess("codebun-host");
    postMessage("named");
  `);
  await writeFile(entry, `
    import { readFileSync } from "node:fs";
    const worker = new Worker(${JSON.stringify(worker)});
    worker.onmessage = () => {
      console.log(readFileSync("/proc/self/task/" + process.pid + "/comm", "utf8").trim());
      worker.terminate();
    };
  `);
  try {
    const child = Bun.spawn([process.execPath, entry], { stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(0);
    expect((await new Response(child.stdout).text()).trim()).toBe("codebun-host");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

testLinux("CodeBun entry points set the Linux process name without starting a window or native agent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-names-"));
  const preload = join(directory, "preload.ts");
  await writeFile(preload, `
    import { mock } from "bun:test";
    setInterval(() => {}, 1000);
    mock.module(${JSON.stringify(join(root, "desktop/src/host/windows/native-window.ts"))}, () => ({
      createNativeWindow: () => new Promise(() => {}),
    }));
  `);
  const entryPoints: [string, string[]][] = [
    ["codebun-cli", [join(root, "src/cli.ts"), "--version"]],
    ["codebun-mcp", [join(root, "src/cli.ts"), "mcp-bridge"]],
    ["codebun-mcp", [join(root, "desktop/src/host/bridge.ts")]],
    ["codebun-host", [join(root, "desktop/src/host/native.ts")]],
  ];
  try {
    for (const [name, commandArguments] of entryPoints) {
      const child = Bun.spawn([process.execPath, "--preload", preload, ...commandArguments], {
        stdin: "pipe", stdout: "ignore", stderr: "pipe",
        env: { ...process.env, CODEBUN_STATE_DIR: join(directory, "state") },
        argv0: name,
      });
      try {
        await until(() => readProcessFile(child.pid, "comm").trim() === name && readProcessFile(child.pid, "cmdline").includes(name));
        expect(readProcessFile(child.pid, "comm").trim()).toBe(name);
        expect(readProcessFile(child.pid, "cmdline")).toContain(name);
      } finally {
        child.kill();
        await child.exited;
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

testLinux("the actual recognizer script names itself before loading its model", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-stt-name-"));
  const previousEnvironment = process.env.CODEBUN_VOICE_DIR;
  process.env.CODEBUN_VOICE_DIR = directory;
  try {
    await mkdir(join(directory, "runtime/lib"), { recursive: true });
    await writeFile(join(directory, "runtime/lib/libsherpa-onnx-c-api.so"), "fixture");
    const [executable, ...commandArguments] = recognizerCommand()!;
    commandArguments[1] = commandArguments[1]!.slice(0, commandArguments[1]!.indexOf('const { dlopen, ptr')) + "setInterval(() => {}, 1000);";
    const child = Bun.spawn([executable!, ...commandArguments], {
      stdin: "pipe", stdout: "ignore", stderr: "pipe", argv0: "codebun-stt",
      env: { ...process.env, BUN_BE_BUN: "1" },
    });
    try {
      await until(() => readProcessFile(child.pid, "comm").trim() === "codebun-stt" && readProcessFile(child.pid, "cmdline").includes("codebun-stt"));
      expect(readProcessFile(child.pid, "comm").trim()).toBe("codebun-stt");
      expect(readProcessFile(child.pid, "cmdline")).toContain("codebun-stt");
    } catch (error) {
      child.kill();
      await child.exited;
      throw new Error(`${error}\n${await new Response(child.stderr).text()}`);
    } finally {
      child.kill();
      await child.exited;
    }
  } finally {
    if (previousEnvironment === undefined) delete process.env.CODEBUN_VOICE_DIR;
    else process.env.CODEBUN_VOICE_DIR = previousEnvironment;
    await rm(directory, { recursive: true, force: true });
  }
});

testLinux("native helper aliases have a CodeBun comm and command line", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-helper-name-"));
  const previousEnvironment = process.env.CODEBUN_STATE_DIR;
  process.env.CODEBUN_STATE_DIR = directory;
  try {
    for (const name of ["codebun-record", "codebun-tts", "codebun-audio", "codebun-notify"]) {
      const command = namedTool(name, [process.execPath, "-e", "await Bun.sleep(10_000)"]);
      const child = Bun.spawn({ ...command, stdout: "ignore", stderr: "ignore" });
      try {
        await until(() => readProcessFile(child.pid, "comm").trim() === name && readProcessFile(child.pid, "cmdline").includes(name));
        expect(readProcessFile(child.pid, "comm").trim()).toBe(name);
        expect(readProcessFile(child.pid, "cmdline")).toContain(name);
        expect(namedTool(name, [process.execPath, "-e", "await Bun.sleep(10_000)"])).toEqual(command);
      } finally {
        child.kill();
        await child.exited;
      }
    }
  } finally {
    if (previousEnvironment === undefined) delete process.env.CODEBUN_STATE_DIR;
    else process.env.CODEBUN_STATE_DIR = previousEnvironment;
    await rm(directory, { recursive: true, force: true });
  }
});

testLinux("helper aliases honor the current PATH and preserve basename dispatch in argv[0]", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-helper-path-"));
  const previousEnvironment = { path: process.env.PATH, state: process.env.CODEBUN_STATE_DIR };
  try {
    const executable = join(directory, "pw-play");
    await writeFile(executable, "fixture", { mode: 0o755 });
    process.env.PATH = directory;
    process.env.CODEBUN_STATE_DIR = join(directory, "state");
    const aliasedCommand = namedTool("codebun-audio", ["pw-play", "file.wav"]);
    expect(readlinkSync(aliasedCommand.cmd[0]!)).toBe(executable);
    expect(aliasedCommand.argv0).toBe("codebun-audio/pw-play");
    expect(aliasedCommand.cmd[1]).toBe("file.wav");
  } finally {
    if (previousEnvironment.path === undefined) delete process.env.PATH;
    else process.env.PATH = previousEnvironment.path;
    if (previousEnvironment.state === undefined) delete process.env.CODEBUN_STATE_DIR;
    else process.env.CODEBUN_STATE_DIR = previousEnvironment.state;
    await rm(directory, { recursive: true, force: true });
  }
});

testLinux("the CLI installer keeps cb as an entry and installs a codebun-cli executable with a standalone previous version", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-cli-install-"));
  const prefix = join(directory, "prefix with 'quote");
  try {
    await mkdir(join(directory, "dist"));
    const binary = "#!/bin/sh\nprintf '%s\\n' \"$0\" \"$@\"\n";
    await writeFile(join(directory, "dist/cb"), binary);
    const install = async () => {
      const child = Bun.spawn([process.execPath, join(root, "scripts/install.ts"), `--prefix=${prefix}`], {
        cwd: directory, stdout: "ignore", stderr: "pipe",
      });
      expect(await child.exited).toBe(0);
    };
    await install();
    const entry = join(prefix, "bin/cb");
    const child = Bun.spawn([entry, "--version"], { stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toBe(`${prefix}/bin/codebun-cli\n--version\n`);
    await install();
    expect(readFileSync(entry + ".previous", "utf8")).toBe(binary);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
