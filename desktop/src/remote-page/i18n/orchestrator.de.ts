import type { pt } from "./orchestrator.pt";

export const de: Record<keyof typeof pt, string> = {
  "orchestrator.state.idle": "bereit",
  "orchestrator.state.queued": "in der Warteschlange",
  "orchestrator.state.starting": "startet",
  "orchestrator.state.running": "arbeitet",
  "orchestrator.state.waiting": "wartet",
  "orchestrator.state.cancelling": "wird gestoppt",
  "orchestrator.state.completed": "erledigt",
  "orchestrator.state.failed": "fehlgeschlagen",
  "orchestrator.state.cancelled": "abgebrochen",
  "orchestrator.state.unknown": "unbekannt",
  "orchestrator.principal": "Principal",
  "orchestrator.detail.folder": "Ordner",
  "orchestrator.work.plan": "Plan",
  "orchestrator.native.state.running": "arbeitet",
  "orchestrator.native.state.completed": "erledigt",
  "orchestrator.native.state.failed": "fehlgeschlagen",
  "orchestrator.native.state.cancelled": "abgebrochen",
};
