import { workInDirectory } from "./working-directory";
import { recordOperation, startRecordedOperation } from "./recorded-operation";
import { sendReply, type InputLines } from "./worker-io";
import type { MachineRequest } from "./requests";

type DirectoryRequest = Extract<MachineRequest, { action: "workInDirectory" }>;

export function runRecordedTask(
  request: DirectoryRequest & { receipt: string },
) {
  return recordOperation(
    request.receipt,
    (signal) => workInDirectory(request, signal),
    () => ({ problem: "command" }),
  );
}

export async function serveMachine(lines: InputLines, bundle: Buffer) {
  const request = JSON.parse((await lines.next()).value) as DirectoryRequest;
  if (request.action !== "workInDirectory")
    throw new Error("Invalid directory request");
  if (request.receipt)
    return sendReply(
      await startRecordedOperation(request.receipt, request, bundle),
    );
  const controller = new AbortController();
  void lines.next().then(
    () => controller.abort(),
    () => controller.abort(),
  );
  await sendReply(await workInDirectory(request, controller.signal));
}
