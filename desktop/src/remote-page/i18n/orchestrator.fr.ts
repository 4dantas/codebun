import type { pt } from "./orchestrator.pt";

export const fr: Record<keyof typeof pt, string> = {
  "orchestrator.state.idle": "prêt",
  "orchestrator.state.queued": "en attente",
  "orchestrator.state.starting": "démarrage",
  "orchestrator.state.running": "en cours",
  "orchestrator.state.waiting": "en attente",
  "orchestrator.state.cancelling": "arrêt en cours",
  "orchestrator.state.completed": "terminé",
  "orchestrator.state.failed": "échec",
  "orchestrator.state.cancelled": "annulé",
  "orchestrator.state.unknown": "inconnu",
  "orchestrator.principal": "Principal",
  "orchestrator.detail.folder": "Dossier",
  "orchestrator.work.plan": "Plan",
  "orchestrator.native.state.running": "en cours",
  "orchestrator.native.state.completed": "terminé",
  "orchestrator.native.state.failed": "échec",
  "orchestrator.native.state.cancelled": "annulé",
};
