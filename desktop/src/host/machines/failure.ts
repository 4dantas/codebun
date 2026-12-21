import { ExecutorSetupError } from "../execution/podman";
import { OutcomeUnknownError } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";

export const unreachableMachine = "Execução isolada: máquina indisponível";

const knownProblems = {
  provider: "Execução isolada: credenciais negadas; o provedor recusou a chave",
  credentials: "Execução isolada: credenciais negadas",
  model: "Execução isolada: selecione um modelo opencode/<modelo>",
  network: "Execução isolada: conexão protegida indisponível",
  image: "Execução isolada: nenhuma imagem confiável configurada",
  podman: "Execução isolada: Podman indisponível",
} as const;

export function workerProblem(failure: unknown) {
  if (failure instanceof OutcomeUnknownError)
    return { error: true, unknown: true };
  if (!(failure instanceof ExecutorSetupError)) return { error: true };
  const setup = Object.entries(knownProblems).find(([, message]) =>
    failure.message.startsWith(message),
  );
  return { error: true, setup: setup?.[0] ?? "podman" };
}

export function remoteFailure(problem: object) {
  if ("unknown" in problem && problem.unknown === true)
    return new OutcomeUnknownError(t("execution.invalidReply"));
  const setup = "setup" in problem ? problem.setup : undefined;
  if (typeof setup === "string" && Object.hasOwn(knownProblems, setup))
    return new ExecutorSetupError(
      knownProblems[setup as keyof typeof knownProblems],
    );
  return new Error("Remote operation failed");
}
