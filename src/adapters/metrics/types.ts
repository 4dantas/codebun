import type { Conversation, StoredEvent, Task, Usage } from "../../domain/types";

export type MetricsEvent =
  StoredEvent | (Omit<StoredEvent<"usage">, "data"> & { data: Usage });
export interface MetricsInput {
  conversations: readonly Conversation[];
  tasks: readonly Task[];
  events: readonly MetricsEvent[];
}
