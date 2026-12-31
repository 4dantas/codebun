import { randomUUID } from "node:crypto";
import {
  killProcessGroup,
  spawnPipedProcess,
  type RunOptions,
  type RunResult,
} from "../../../../src/adapters/process/process";
import { isJpegCapture, maxJpegCharacters } from "../../contracts/live-frame";
import { CAPTURE_TIMEOUT_MS, registerLiveDisplay } from "./desktop-capture";

const REPLY_SEPARATOR = 0x1e;
const LINE_FEED = 0x0a;
const SPACE = 0x20;
const REQUEST_ID_BYTES = 36;
const UNICODE_LINE_BREAKS = /[\u2028\u2029]/g;
const FRAME_REPLY_BYTES = REQUEST_ID_BYTES + 1 + maxJpegCharacters;

class OutputBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  isTruncated = false;

  constructor(private readonly limit: number) {}

  append(chunk: Buffer) {
    if (chunk.length === 0) return;
    const remaining = this.limit - this.size;
    if (chunk.length > remaining) this.isTruncated = true;
    if (remaining <= 0) return;
    const accepted = chunk.subarray(0, remaining);
    this.chunks.push(accepted);
    this.size += accepted.length;
  }

  readBytes() {
    return Buffer.concat(this.chunks, this.size);
  }
}

class JobOutput {
  private frame?: OutputBuffer;

  constructor(
    private readonly reply: OutputBuffer,
    private readonly receiveFrame: (frame: Buffer, isTruncated: boolean) => void,
  ) {}

  append(chunk: Buffer) {
    let start = 0;
    while (start < chunk.length) {
      const boundary = chunk.indexOf(
        this.frame ? LINE_FEED : REPLY_SEPARATOR,
        start,
      );
      const target = this.frame ?? this.reply;
      target.append(
        chunk.subarray(start, boundary < 0 ? chunk.length : boundary),
      );
      if (boundary < 0) return;
      start = boundary + 1;
      if (this.frame) {
        this.receiveFrame(this.frame.readBytes(), this.frame.isTruncated);
        this.frame = undefined;
      } else {
        this.frame = new OutputBuffer(FRAME_REPLY_BYTES);
      }
    }
  }
}

class DesktopRequests {
  private pending?: {
    requestId: string;
    resolve: (jpeg?: string) => void;
  };

  constructor(private readonly send: (requestId: string) => void) {}

  async capture(signal: AbortSignal) {
    if (signal.aborted || this.pending) return;
    const requestId = randomUUID();
    const { promise, resolve } = Promise.withResolvers<string | undefined>();
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
    ]);
    const cancel = () => resolve(undefined);
    this.pending = { requestId, resolve };
    deadline.addEventListener("abort", cancel, { once: true });
    try {
      this.send(requestId);
      return await promise;
    } finally {
      deadline.removeEventListener("abort", cancel);
      this.pending = undefined;
    }
  }

  receive(frame: Buffer, isTruncated: boolean) {
    if (!this.pending || frame[REQUEST_ID_BYTES] !== SPACE) return;
    const requestId = frame.toString("ascii", 0, REQUEST_ID_BYTES);
    if (requestId !== this.pending.requestId) return;
    const jpeg = isTruncated ? "" : frame.toString("utf8", REQUEST_ID_BYTES + 1);
    this.pending.resolve(isJpegCapture(jpeg) ? jpeg : undefined);
  }

  close() {
    this.pending?.resolve(undefined);
  }
}

async function collectJobOutput(
  child: ReturnType<typeof spawnPipedProcess>,
  requests: DesktopRequests,
  maxOutput: number,
) {
  const stdout = new OutputBuffer(maxOutput);
  const stderr = new OutputBuffer(maxOutput);
  const output = new JobOutput(stdout, (frame, isTruncated) =>
    requests.receive(frame, isTruncated),
  );
  const [code] = await Promise.all([
    child.exited,
    readProcessStream(child.stdout, (chunk) => output.append(chunk)),
    readProcessStream(child.stderr, (chunk) => stderr.append(chunk)),
  ]);
  return {
    code,
    stdout: stdout.readBytes(),
    stderr: stderr.readBytes().toString(),
    truncated: stdout.isTruncated || stderr.isTruncated,
  };
}

async function readProcessStream(
  stream: ReadableStream<Uint8Array>,
  append: (chunk: Buffer) => void,
) {
  const reader = stream.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) return;
    append(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }
}

function escapeUnicodeLineBreaks(json: string) {
  return json.replace(UNICODE_LINE_BREAKS, (separator) =>
    separator === "\u2028" ? "\\u2028" : "\\u2029",
  );
}

async function writeJobLine(
  input: ReturnType<typeof spawnPipedProcess>["stdin"],
  line: string,
) {
  input.write(line + "\n");
  await input.flush();
}

export async function runLiveJobProcess(
  screen: string,
  argv: string[],
  options: RunOptions,
): Promise<RunResult> {
  const { signal, input, maxOutput, timeoutMs } = options;
  if (
    typeof input !== "string" ||
    maxOutput === undefined ||
    timeoutMs === undefined
  )
    throw new Error("Missing isolated job input or limits");
  signal?.throwIfAborted();
  const child = spawnPipedProcess(argv, options);
  const stop = () => killProcessGroup(child.pid);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  const requests = new DesktopRequests((requestId) => {
    void writeJobLine(child.stdin, requestId).catch(() => undefined);
  });
  signal?.addEventListener("abort", stop, { once: true });
  void writeJobLine(child.stdin, escapeUnicodeLineBreaks(input)).catch(stop);
  const registered = registerLiveDisplay(screen, (captureSignal) =>
    requests.capture(captureSignal),
  );
  try {
    const finished = await collectJobOutput(child, requests, maxOutput);
    signal?.throwIfAborted();
    return { ...finished, timedOut };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    stop();
    requests.close();
    await (await registered)();
  }
}
