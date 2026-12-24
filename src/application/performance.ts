import type { PerformanceSample } from "../domain/performance";
import type { ConversationStore } from "../ports/persistence";

interface PerformanceSource {
  store: Pick<ConversationStore, "tryWrite" | "event">;
  conversation: { id: string };
  main: { id: string };
}

export function recordPerformance(source: PerformanceSource, sample: PerformanceSample) {
  try {
    source.store.tryWrite(() => source.store.event(source.conversation.id, source.main.id, "performance", sample));
  } catch {}
}
