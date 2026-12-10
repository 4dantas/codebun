import { errorMessage } from "../../../../src/domain/types";
import {
  documentServiceId,
  isDocumentCommand,
} from "../../contracts/document-commands";

type NativeHandlers = Record<string, (input: unknown) => unknown>;

export function nativeLink(
  handlers: NativeHandlers,
  write: (line: string) => void,
  report: (operation: string, error: unknown) => void,
) {
  const send = (message: object) => write(`${JSON.stringify(message)}\n`);
  return {
    emit(event: string, payload: unknown) {
      send({ event, payload });
    },
    async receive(line: string) {
      if (!line.trim()) return;
      let request: unknown;
      try {
        request = JSON.parse(line);
      } catch (error) {
        return report("native link: unreadable line", error);
      }
      const {
        id,
        command,
        input: sentInput,
      } = (request && typeof request === "object" ? request : {}) as {
        id?: unknown;
        command?: unknown;
        input?: unknown;
      };
      const input = sentInput ?? undefined;
      if (typeof id !== "number")
        return report("native link: call without id", line.slice(0, 200));
      const handler = findNativeHandler(handlers, command);
      if (!handler)
        return send({ id, error: `Unknown command: ${String(command)}` });
      try {
        send({ id, result: (await handler(input)) ?? null });
      } catch (error) {
        report(String(command), error);
        send({ id, error: errorMessage(error) });
      }
    },
  };
}

function findNativeHandler(handlers: NativeHandlers, command: unknown) {
  if (typeof command !== "string") return undefined;
  if (isDocumentCommand(command)) {
    if (!Object.hasOwn(handlers, "plugin")) return undefined;
    return (input: unknown) =>
      handlers.plugin!({ id: documentServiceId, name: command, input });
  }
  return Object.hasOwn(handlers, command) ? handlers[command] : undefined;
}

export async function readLines(
  stream: ReadableStream<Uint8Array>,
  receiveLine: (text: string) => unknown,
) {
  const decoder = new TextDecoder();
  let partialLine = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    const lines = (partialLine + decoder.decode(chunk, { stream: true })).split(
      "\n",
    );
    partialLine = lines.pop()!;
    for (const line of lines) receiveLine(line);
  }
  partialLine += decoder.decode();
  if (partialLine) receiveLine(partialLine);
}
