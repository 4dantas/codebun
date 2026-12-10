import type { pt } from "./orchestrator.pt";

export const en: Record<keyof typeof pt, string> = {
  "orchestrator.state.idle": "ready",
  "orchestrator.state.queued": "queued",
  "orchestrator.state.starting": "starting",
  "orchestrator.state.running": "working",
  "orchestrator.state.waiting": "waiting",
  "orchestrator.state.cancelling": "stopping",
  "orchestrator.state.completed": "done",
  "orchestrator.state.failed": "failed",
  "orchestrator.state.cancelled": "cancelled",
  "orchestrator.state.unknown": "unknown",
  "orchestrator.principal": "Principal",
  "orchestrator.detail.folder": "Folder",
  "orchestrator.work.plan": "Plan",
  "orchestrator.native.state.running": "working",
  "orchestrator.native.state.completed": "done",
  "orchestrator.native.state.failed": "failed",
  "orchestrator.native.state.cancelled": "cancelled",
};
