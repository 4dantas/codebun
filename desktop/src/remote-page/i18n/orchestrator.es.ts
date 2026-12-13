import type { pt } from "./orchestrator.pt";

export const es: Record<keyof typeof pt, string> = {
  "orchestrator.state.idle": "listo",
  "orchestrator.state.queued": "en cola",
  "orchestrator.state.starting": "iniciando",
  "orchestrator.state.running": "trabajando",
  "orchestrator.state.waiting": "en espera",
  "orchestrator.state.cancelling": "deteniendo",
  "orchestrator.state.completed": "completado",
  "orchestrator.state.failed": "error",
  "orchestrator.state.cancelled": "cancelado",
  "orchestrator.state.unknown": "desconocido",
  "orchestrator.principal": "Principal",
  "orchestrator.detail.folder": "Carpeta",
  "orchestrator.work.plan": "Plan",
  "orchestrator.native.state.running": "trabajando",
  "orchestrator.native.state.completed": "completado",
  "orchestrator.native.state.failed": "error",
  "orchestrator.native.state.cancelled": "cancelado",
};
