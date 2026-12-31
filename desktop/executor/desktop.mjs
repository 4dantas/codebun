import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { baseEnvironment, project } from "./commands.mjs";

const virtualDisplay = ":99";
const displayStartupTimeoutMs = 3000;
const captureTimeoutMs = 4000;
const maxDesktopJpegBytes = 1_500_000;
const captureRequestId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const projectEventLimit = 90;
const fileActions = new Map([
  ["OPEN", ["Read", "36"]],
  ["CLOSE_WRITE", ["Write", "32"]],
  ["CREATE", ["Create", "32"]],
  ["DELETE", ["Delete", "31"]],
  ["MOVED_FROM", ["Move from", "33"]],
  ["MOVED_TO", ["Move to", "33"]],
]);

function openActivityTerminal(env, engine) {
  return Bun.spawn(
    [
      "xterm",
      "-geometry",
      "120x38+0+0",
      "-fa",
      "DejaVu Sans Mono",
      "-fs",
      "11",
      "-bg",
      "#101820",
      "-fg",
      "#d6e3ee",
      "-b",
      "16",
      "-bw",
      "0",
      "-xrm",
      "XTerm*allowWindowOps:false",
      "-e",
      process.execPath,
      import.meta.path,
      "--activity",
      engine,
    ],
    { env, cwd: project, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  );
}

async function startDesktop(engine) {
  const env = { ...baseEnvironment, DISPLAY: virtualDisplay, LANG: "C.UTF-8" };
  const display = Bun.spawn(
    [
      "Xvfb",
      virtualDisplay,
      "-displayfd",
      "1",
      "-screen",
      "0",
      "1024x640x24",
      "-nolisten",
      "tcp",
      "-noreset",
    ],
    { env, cwd: project, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  const timeout = setTimeout(() => display.kill(), displayStartupTimeoutMs);
  try {
    const ready = await display.stdout.getReader().read();
    if (ready.done) return;
    const terminal = openActivityTerminal(env, engine);
    return () => {
      terminal.kill();
      display.kill();
    };
  } catch {
    display.kill();
  } finally {
    clearTimeout(timeout);
  }
}

function printFileEvent(line) {
  const separator = line.indexOf(" ");
  const event = line.slice(0, separator);
  if (event.includes("ISDIR")) return;
  const action = fileActions.get(event.split(",")[0]);
  if (!action) return;
  const [label, color] = action;
  const path = line
    .slice(separator + 1)
    .replace(/^\.\//, "")
    .replace(/[\p{C}]/gu, "")
    .slice(0, projectEventLimit);
  const clock = new Date().toISOString().slice(11, 19);
  console.log(
    `\x1b[90m${clock}\x1b[0m   \x1b[${color}m${label.padEnd(10)}\x1b[0m ${path}`,
  );
}

export async function showProjectActivity(engine) {
  console.log(
    "\x1b[?25l\x1b[1;36mCodeBun   /   " +
      engine +
      "\x1b[0m   " +
      project +
      "\n",
  );
  const monitor = Bun.spawn(
    [
      "inotifywait",
      "--monitor",
      "--recursive",
      "--quiet",
      "--event",
      "open,close_write,create,delete,moved_to,moved_from",
      "--exclude",
      "(^|/)(\\.git|node_modules)(/|$)",
      "--format",
      "%e %w%f",
      ".",
    ],
    { cwd: project, stdout: "pipe", stderr: "ignore" },
  );
  const lines = createInterface({ input: Readable.fromWeb(monitor.stdout) });
  for await (const line of lines) printFileEvent(line);
}

async function readDesktopJpeg(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += chunk.byteLength;
    if (size > maxDesktopJpegBytes) return;
    chunks.push(chunk);
  }
}

async function captureDesktopJpeg(signal) {
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(captureTimeoutMs),
  ]);
  deadline.throwIfAborted();
  const capture = Bun.spawn(
    [
      "/usr/bin/import",
      "-display",
      virtualDisplay,
      "-window",
      "root",
      "-quality",
      "72",
      "jpeg:-",
    ],
    { env: baseEnvironment, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  const stop = () => capture.kill("SIGKILL");
  deadline.addEventListener("abort", stop, { once: true });
  try {
    const jpeg = await readDesktopJpeg(capture.stdout);
    if (jpeg && (await capture.exited) === 0 && !deadline.aborted)
      return jpeg.toString("base64");
  } finally {
    deadline.removeEventListener("abort", stop);
    stop();
  }
}

export function createDesktopRequests() {
  let display;
  let pending;
  return {
    watchDisplay(signal) {
      display = signal;
    },
    async replyToCapture(requestId) {
      if (!captureRequestId.test(requestId)) return;
      let jpeg;
      if (display && !display.aborted && !pending) {
        pending = captureDesktopJpeg(display).catch(() => undefined);
        jpeg = await pending;
        pending = undefined;
      }
      process.stdout.write(`\x1e${requestId} ${jpeg ?? ""}\n`);
    },
  };
}

export async function executeWithDesktop(job, engine, env, desktopRequests) {
  const closeDesktop = await startDesktop(job.engine).catch(() => undefined);
  if (!closeDesktop) return engine.execute(job, env);
  const guidance =
    "The user can watch this isolated display. For local static HTML previews, use netsurf-gtk on DISPLAY=:99 when shell access is available. Keep secrets off screen.";
  const prompt = [guidance, job.prompt].join("\n\n");
  const display = new AbortController();
  desktopRequests?.watchDisplay(display.signal);
  try {
    return await engine.execute(
      { ...job, prompt },
      { ...env, DISPLAY: virtualDisplay },
    );
  } finally {
    display.abort();
    closeDesktop();
  }
}
