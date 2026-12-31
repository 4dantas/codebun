import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../src/adapters/process/process";

const fakePodman = String.raw`
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { once } from "node:events";

const { CODEBUN_TEST_DISPLAY_DIRECTORY: directory, CODEBUN_TEST_DISPLAY_MODE: mode } = process.env;
const trace = (event) => appendFileSync(directory + "/trace", event + "\n");
const [, command, ...args] = Bun.argv.slice(2);
const jpeg = "/9j/";
const reply = { text: "resposta íntegra\nsegunda linha", usage: { inputTokens: 7 } };

if (command === "info") {
  console.log("true");
} else if (command === "image") {
  trace("inspect");
  console.log("f".repeat(64) + (mode === "legacy" ? "" : " 1"));
} else if (command === "exec") {
  trace("exec");
  process.stdout.write(Buffer.from(jpeg, "base64"));
} else if (command === "run") {
  await executeFakeJob(args);
} else if (command !== "rm") {
  throw new Error("Unexpected Podman command: " + command);
}

async function executeFakeJob(args) {
  const hasLiveChannel = args.at(-1) === "--live-stdio";
  const input = hasLiveChannel ? createInterface({ input: process.stdin }) : undefined;
  const payload = input ? (await once(input, "line"))[0] : await Bun.stdin.text();
  const job = JSON.parse(payload);
  if (hasLiveChannel && args.at(-2) !== "f".repeat(64)) throw new Error("Image was not pinned");
  input?.on("line", (request) => void sendFrame(request));
  if (job.prompt !== "observe\u2028a\u2029tela") throw new Error("Prompt was changed");
  trace((hasLiveChannel ? "live:" : "legacy:") + Boolean(job.live));
  while (!existsSync(directory + "/release")) await Bun.sleep(10);
  input?.close();
  if (input) process.stdin.pause();
  console.log(JSON.stringify(reply));
}

async function sendFrame(request) {
  trace("capture");
  if (mode === "timeout") return;
  const body = mode === "refused" ? "" : mode === "oversized" ? jpeg + "a".repeat(2_000_000) : jpeg;
  process.stdout.write("\x1e" + request + " ");
  await Bun.sleep(20);
  process.stdout.write(body + "\n");
}
`;

const testJob = `
const { CODEBUN_TEST_DISPLAY_DIRECTORY: directory, CODEBUN_TEST_DISPLAY_MODE: mode,
  CODEBUN_TEST_DISPLAY_ROUTE: route, CODEBUN_TEST_DISPLAY_RUNTIME: runtime,
  CODEBUN_TEST_DISPLAY_SOURCE: source } = process.env;
const { dispatchJob, serveJob } = await import(source + "/execution/transport.ts");
const { captureDesktop, displayHeader, serveDisplay } = await import(source + "/execution/desktop-capture.ts");
const { run } = await import(source + "/../../../src/adapters/process/process.ts");
const { existsSync } = await import("node:fs");
const signal = AbortSignal.timeout(8000);
const screen = crypto.randomUUID();
const job = {
  engine: "fake", prompt: "observe\\u2028a\\u2029tela", readOnly: true, files: {},
  limits: {cpu: null, memoryMiB: null, diskGiB: null, internet: false, lan: false, credentials: false},
};
const headers = { [displayHeader]: screen };
await Bun.write(directory + "/executor.json", JSON.stringify({
  runtime, images: {fake: "localhost/fake:1"}, secrets: {},
}));
const execution = route === "paired"
  ? serveJob(new Request("http://worker/v1/execute", {
      method: "POST", headers: { ...headers, "X-CodeBun-Execution": "1" },
      body: JSON.stringify(job), signal,
    }), directory).then((reply) => reply.json())
  : dispatchJob("local", { ...job, ...(mode !== "disabled" && { displayId: screen }) }, signal, directory);
let traceBefore;
let capture;
let denied;
let captureMs;
try {
  const trace = directory + "/trace";
  while (!existsSync(trace) || !(await Bun.file(trace).text()).includes(":")) {
    signal.throwIfAborted();
    await Bun.sleep(10);
  }
  if (route === "paired") {
    const deniedRequest = new Request("http://worker/v1/display", {
      headers: { ...headers, origin: "http://other" }, signal,
    });
    denied = (await serveDisplay(deniedRequest)).status;
  }
  traceBefore = (await Bun.file(trace).text()).trim().split("\\n");
  const requestedAt = performance.now();
  capture = await requestFrame();
  captureMs = performance.now() - requestedAt;
} finally {
  await Bun.write(directory + "/release", "");
}
const reply = await execution;
const trace = (await Bun.file(directory + "/trace").text()).trim().split("\\n");
console.log(JSON.stringify({ traceBefore, trace, capture, captureMs, denied, reply }));

async function requestFrame() {
  if (mode === "disabled") return;
  if (route === "paired") {
    return serveDisplay(new Request("http://worker/v1/display", { headers, signal }))
      .then((reply) => reply.json());
  }
  if (route === "ssh") {
    const worker = await run([process.execPath, "-e", \`
      const { serveMachine } = await import(\${JSON.stringify(source + "/machines/ssh-browser-worker.ts")});
      async function* requests() { yield JSON.stringify({ action: "display", screen: \${JSON.stringify(screen)} }); }
      await serveMachine(requests());
    \`], { signal });
    if (worker.code !== 0) throw new Error(worker.stderr);
    return JSON.parse(worker.stdout.toString());
  }
  return { jpeg: await captureDesktop(screen, signal) };
}
`;

const testNativePodman = process.platform === "linux" ? test : test.skip;
testNativePodman.each([
  ["krun", "local", "supported", "/9j/"],
  ["crun", "local", "supported", "/9j/"],
  ["krun", "ssh", "supported", "/9j/"],
  ["krun", "paired", "supported", "/9j/"],
  ["krun", "local", "refused", undefined],
  ["krun", "local", "oversized", undefined],
  ["krun", "local", "timeout", undefined],
  ["krun", "ssh", "timeout", undefined],
  ["crun", "local", "legacy", "/9j/"],
  ["krun", "local", "disabled", undefined],
] as const)("%s %s desktop capture with %s image", async (runtime, route, mode, jpeg) => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-display-test-"));
  try {
    await writeFile(join(directory, "podman"), `#!${process.execPath}\n` + fakePodman, { mode: 0o700 });
    const execution = await run([process.execPath, "-e", testJob], {
      env: {
        PATH: directory + ":" + process.env.PATH,
        CODEBUN_TEST_DISPLAY_DIRECTORY: directory,
        CODEBUN_TEST_DISPLAY_MODE: mode,
        CODEBUN_TEST_DISPLAY_ROUTE: route,
        CODEBUN_TEST_DISPLAY_RUNTIME: runtime,
        CODEBUN_TEST_DISPLAY_SOURCE: join(import.meta.dir, "../src/host"),
      },
      timeoutMs: 10_000,
    });
    expect(execution.stderr).toBe("");
    expect(execution.code).toBe(0);
    const { traceBefore, trace, capture, captureMs, denied, reply } = JSON.parse(execution.stdout.toString());
    const expectedTrace = mode === "disabled" ? ["legacy:false"]
      : ["inspect", mode === "legacy" ? "legacy:true" : "live:true"];
    expect(traceBefore).toEqual(expectedTrace);
    if (mode !== "disabled") expectedTrace.push(mode === "legacy" ? "exec" : "capture");
    expect(trace).toEqual(expectedTrace);
    expect(capture).toEqual(mode === "disabled" ? undefined : jpeg ? { jpeg } : {});
    if (mode === "timeout") expect(captureMs).toBeGreaterThanOrEqual(3900);
    if (route === "paired") expect(denied).toBe(403);
    expect(reply).toEqual({ text: "resposta íntegra\nsegunda linha", usage: { inputTokens: 7 } });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 12_000);
