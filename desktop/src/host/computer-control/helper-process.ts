import type {
  ComputerHelperError,
  ComputerHelperEvent,
  ComputerHelperMessage,
  ComputerHelperRequest,
  ComputerHelperResult,
} from "../../contracts/computer-control";
import { killProcessGroup, spawnPipedProcess } from "../../../../src/adapters/process/process";
import { defaultInterface } from "../native-interface";
import { readLines } from "../windows/native-link";

const REQUEST_TIMEOUT_MS = 180_000;

export type { ComputerHelperEvent };

export interface ComputerHelper {
  request(request: ComputerHelperRequest): Promise<ComputerHelperResult>;
  kill(): void;
}

export type OpenComputerHelper = (
  onEvent: (event: ComputerHelperEvent) => void,
) => ComputerHelper;

export class ComputerHelperFailure extends Error {
  constructor(
    readonly code: ComputerHelperError,
    detail?: string,
  ) {
    super(detail ?? code);
  }
}

export class ComputerHelperReplies {
  private lastRequestId = 0;
  private readonly pending = new Map<number, ReturnType<typeof Promise.withResolvers<ComputerHelperResult>>>();

  constructor(private readonly onEvent: (event: ComputerHelperEvent) => void) {}

  expect() {
    const id = ++this.lastRequestId;
    const reply = Promise.withResolvers<ComputerHelperResult>();
    this.pending.set(id, reply);
    return { id, reply: reply.promise.finally(() => this.pending.delete(id)) };
  }

  receive(line: string) {
    if (!line.trim()) return;
    const message = JSON.parse(line) as ComputerHelperMessage;
    if ("event" in message) return this.onEvent(message);
    const reply = this.pending.get(message.id);
    if ("error" in message) reply?.reject(new ComputerHelperFailure(message.error, message.detail));
    else reply?.resolve(message.result);
  }

  rejectAll(failure: ComputerHelperFailure) {
    for (const reply of this.pending.values()) reply.reject(failure);
  }
}

export const openComputerHelper: OpenComputerHelper = (onEvent) => {
  const replies = new ComputerHelperReplies(onEvent);
  const helper = spawnPipedProcess([defaultInterface().command[0]!, "computer-control"], {});
  const kill = () => killProcessGroup(helper.pid);
  const closeReplies = () => {
    replies.rejectAll(new ComputerHelperFailure("closed"));
    onEvent({ event: "closed" });
  };
  void readLines(helper.stdout, (line) => replies.receive(line)).catch(kill);
  void readLines(helper.stderr, (line) => console.error(line)).catch(kill);
  void helper.exited.then(closeReplies);
  return {
    async request(request) {
      const { id, reply } = replies.expect();
      reply.catch(() => undefined);
      helper.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
      await helper.stdin.flush();
      if (request.command === "resume" && request.afterIdleMs !== undefined) return reply;
      const timer = setTimeout(kill, REQUEST_TIMEOUT_MS);
      return reply.finally(() => clearTimeout(timer));
    },
    kill,
  };
};
