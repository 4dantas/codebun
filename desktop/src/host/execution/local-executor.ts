import { executorVault } from "./executor-credentials";
import {
  availableRuntimes,
  queryPodman,
  type PodmanQuery,
} from "./podman-query";
export { availableRuntimes, queryPodman } from "./podman-query";
import type {
  EnvironmentContext,
  ExecutorSetupRequest,
  ExecutorContext,
  LocalExecutorReport,
} from "../../contracts/local-executor";
import { t } from "../../../../src/i18n/core";
import { type ExecutorConfig, readExecutorConfig } from "./podman";
import { configurationRoot } from "./preferences";
import { readUnchangedConfig, commitConfiguration } from "./executor-commit";
import { listChoices, checkResources, selectedConfig } from "./executor-choices";
export { configurationRevision, readUnchangedConfig, commitConfiguration } from "./executor-commit";
export { environmentContext, localSetupContext, executorContext, installationContext } from "./executor-contexts";

export async function inspectLocalExecutor(
  context: ExecutorContext,
  directory = configurationRoot,
  query: PodmanQuery = queryPodman,
  vault = executorVault,
): Promise<LocalExecutorReport> {
  let config: ExecutorConfig;
  try {
    config = await readExecutorConfig(directory);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
    )
      return listChoices(context, query);
    return { status: "invalid" };
  }
  if (!(await availableRuntimes(query)).includes(config.runtime))
    return { status: "runtime" };
  const report = await checkResources(context, config, query, vault);
  return report.status === "missing"
    ? listChoices(context, query, config)
    : report;
}

export function checkContext(
  expected: EnvironmentContext,
  candidate: EnvironmentContext,
) {
  if (expected.target !== candidate.target)
    throw new Error(t("execution.targetChanged"));
  if (expected.localSetupFor !== candidate.localSetupFor)
    throw new Error(t("execution.settingsChanged"));
  for (const field of Object.keys(expected) as (keyof EnvironmentContext)[])
    if (expected[field] !== candidate[field])
      throw new Error(t("execution.settingsChanged"));
}

export async function saveLocalExecutor(
  currentContext: () => ExecutorContext,
  request: ExecutorSetupRequest,
  directory = configurationRoot,
  query: PodmanQuery = queryPodman,
): Promise<LocalExecutorReport> {
  const context = currentContext();
  checkContext(context, request.context);
  const previous = request.revision
    ? await readUnchangedConfig(directory, request.revision)
    : undefined;
  const available = await listChoices(context, query, previous);
  if (available.status !== "missing") return available;
  const config = selectedConfig(request, available, previous);
  const report = await checkResources(context, config, query);
  if (report.status !== "ready") return report;
  await commitConfiguration(directory, config, request.revision, () =>
    checkContext(context, currentContext()),
  );
  return report;
}
