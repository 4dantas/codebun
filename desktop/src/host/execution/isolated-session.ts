import { coordinateRemote } from "./principal";
import { approvedRecipe } from "../../../../src/adapters/workspace/project-recipe";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import type { EngineId, NativeSession, SessionOptions } from "../../../../src/domain/types";
import type { DesktopSession } from "../ports/session-port";
import { dispatchRemoteJob } from "./transport";
import { type Policy, holdPrincipalSlot } from "./remote-slots";
import { executeTurn } from "./isolated-turn";

export type Dispatcher = typeof dispatchRemoteJob;

export function createIsolatedSession(
  session: IsolatedSession,
  dispatch: Dispatcher,
): NativeSession {
  const { engine, options } = session;
  let active: AbortController | undefined;
  const interrupt = async () => active?.abort();
  return {
    id: "",
    isStateless: true,
    engine,
    capabilities: {
      selectedModel: options.model,
      effort: options.effort,
      models: options.model ? [options.model] : [],
      resume: false,
      multiRoot: false,
      nativeSubagents: false,
      mcp: false,
      plan: true,
    },
    async turn(prompt) {
      if (active) throw new Error("Isolated execution is already running");
      active = new AbortController();
      try {
        const { signal } = active;
        const principal = session.principal;
        if (principal)
          return await coordinateRemote(
            principal,
            prompt,
            signal,
            (request, nonce) =>
              holdPrincipalSlot(principal, session.policy.target, () =>
                executeTurn(session, request, { dispatch, signal, nonce }),
              ),
          );
        return await executeTurn(session, prompt, { dispatch, signal });
      } catch (error) {
        if (active.signal.aborted && !(error instanceof OutcomeUnknownError)) return { status: "cancelled", text: "" };
        session.reportSetupFailure(error);
        throw error;
      } finally {
        active = undefined;
      }
    },
    interrupt,
    close: interrupt,
  };
}

export interface IsolatedSession {
  principal?: DesktopSession;
  usage(usage: import("../../../../src/domain/types").UsageTotals): void;
  receipt(files: Record<string, string>): string | undefined;
  recipe(): ReturnType<typeof approvedRecipe>;
  report(
    bytes: number | undefined,
    omitted: string[],
    checks?: import("./job").ExecutionReply["checks"],
  ): void;
  engine: EngineId;
  options: SessionOptions;
  sshDirectory?: string;
  watch(): { id: string; close(): void } | undefined;
  checkPolicy(): void;
  taskContext(): string;
  attachments(): string[];
  reportSetupFailure(failure: unknown): void;
  policy: Policy;
}
