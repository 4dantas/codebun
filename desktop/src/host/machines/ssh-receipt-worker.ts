import { markOperation, operationResult } from "../execution/receipt-storage";
import { sendReply, type InputLines } from "./worker-io";

export async function serveMachine(lines: InputLines) {
  const request = JSON.parse((await lines.next()).value);
  if (request.action === "cancel") {
    await markOperation(request.receipt, "cancel");
    return sendReply({ requested: true });
  }
  if (request.action === "recover")
    return sendReply(await operationResult(request.receipt));
  throw new Error("Invalid receipt operation");
}
