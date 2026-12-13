import type { UsageTotals } from "./types";

export interface ReplyMetrics extends UsageTotals {
  durationMs: number;
  firstTextMs?: number;
  estimated?: boolean;
  interrupted?: boolean;
}

export interface ReplyMeasurement {
  conversationId: string;
  actorId: string;
  afterMessageId: number;
  reply: ReplyMetrics;
}
