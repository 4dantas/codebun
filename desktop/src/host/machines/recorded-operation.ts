import { run } from "../../../../src/adapters/process/process";
import {
  acceptOperation,
  markOperation,
  operationCancelled,
  operationResult,
  saveReceipt,
} from "../execution/receipt-storage";

const backgroundTimeoutMs = 32 * 60_000;
const cancellationCheckMs = 500;
const backgroundCommand = [
  "const input=await Bun.stdin.text()",
  'const boundary=input.indexOf("\\n")',
  'const bytes=Buffer.from(input.slice(0,boundary),"base64")',
  'const url=URL.createObjectURL(new Blob([Bun.gunzipSync(bytes)],{type:"text/javascript"}))',
  "const worker=await import(url)",
  "URL.revokeObjectURL(url)",
  "await worker.runRecordedTask(JSON.parse(input.slice(boundary+1)))",
].join(";");

export async function recordOperation(
  key: string,
  execute: (signal: AbortSignal) => Promise<unknown>,
  problem: (failure: unknown) => object,
) {
  const controller = new AbortController();
  const check = async () => {
    if (await operationCancelled(key)) controller.abort();
  };
  const timer = setInterval(
    () => void check().catch(() => controller.abort()),
    cancellationCheckMs,
  );
  try {
    await markOperation(key, "running");
    await check();
    controller.signal.throwIfAborted();
    const reply = await execute(controller.signal).catch(problem);
    await saveReceipt(key, reply);
    return reply;
  } finally {
    clearInterval(timer);
    await markOperation(key, "finished");
  }
}

export async function startRecordedOperation(
  key: string,
  request: object,
  bundle: Buffer,
) {
  if (await acceptOperation(key)) {
    await run(
      [
        process.execPath,
        "--no-install",
        "--no-env-file",
        "-e",
        backgroundCommand,
      ],
      {
        input: bundle.toString("base64") + "\n" + JSON.stringify(request),
        timeoutMs: backgroundTimeoutMs,
      },
    );
  }
  const outcome = await operationResult(key);
  if (!outcome || (typeof outcome === "object" && "pending" in outcome))
    return { error: true, unknown: true };
  return outcome;
}
