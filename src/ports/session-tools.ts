import type { EngineId, SessionOptions } from "../domain/types";

export interface SessionPreparer {
  readonly preparesSideQuestions?: boolean;
  prepare(options: SessionOptions, engine: EngineId): Promise<void>;
}

export type SessionTools = readonly SessionPreparer[];
