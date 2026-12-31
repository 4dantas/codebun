import type { Message } from "../../../../src/domain/types";
import type { TranscriptDelta } from "../../contracts/protocol";
import { callTranscriptRows, type Call } from "./call-state";

function readCallMessages(call: Call): Message[] {
  if (!call.actorId) return [];
  return call.core.store
    .messages(
      call.core.conversation.id,
      callTranscriptRows,
      { actorId: call.actorId },
    )
    .filter((row) => ["user", "assistant", "tool"].includes(row.role));
}

export function readCallTranscript(call: Call): TranscriptDelta | undefined {
  const changedRows = readCallMessages(call).filter(
    (row) => call.sentRowTexts.get(row.id) !== row.text,
  );
  for (const row of changedRows) call.sentRowTexts.set(row.id, row.text);
  const reset = call.needsRowReset;
  call.needsRowReset = false;
  return reset || changedRows.length
    ? { conversationId: call.core.conversation.id, reset, rows: changedRows }
    : undefined;
}
