import type {
  EnvironmentInstallation,
  InstallationStage,
} from "../../../../src/domain/execution-settings";
import { t } from "../../../../src/i18n/core";

export type ReportStage = (progress: InstallationStage) => void;

interface InstallationReport {
  status: string;
  failedEngine?: string;
  detail?: string;
}

interface TrackedInstallation<Report extends InstallationReport> {
  target: string;
  engines: string[];
  first: InstallationStage;
  install: (reportStage: ReportStage) => Promise<Report>;
  isComplete: (report: Report) => boolean;
  announce: (isComplete: boolean) => void;
}

const installations = new Map<string, EnvironmentInstallation>();
const watchers = new Set<() => void>();

export function environmentInstallations() {
  return [...installations.values()];
}

export function watchInstallations(showChange: () => void) {
  watchers.add(showChange);
  return () => void watchers.delete(showChange);
}

function showChangeEverywhere() {
  for (const showChange of watchers) showChange();
}

async function installWhileShowingStages<Report extends InstallationReport>(
  installation: TrackedInstallation<Report>,
) {
  const { target, engines, first, install } = installation;
  let progress = first;
  const publish = (failure?: EnvironmentInstallation["failure"]) => {
    installations.set(target, { target, engines, ...progress, failure });
    showChangeEverywhere();
  };
  try {
    publish();
    const report = await install((next) => {
      progress = next;
      publish();
    });
    return { report, publish };
  } catch (error) {
    publish({ status: "error" });
    installation.announce(false);
    throw error;
  }
}

export function dismissFailedInstallation(
  target: string,
  isResolved: (installation: EnvironmentInstallation) => boolean,
) {
  const installation = installations.get(target);
  if (!installation?.failure || !isResolved(installation)) return;
  installations.delete(target);
  showChangeEverywhere();
}

export async function trackInstallation<Report extends InstallationReport>(
  installation: TrackedInstallation<Report>,
) {
  const { target, isComplete, announce } = installation;
  const current = installations.get(target);
  if (current && !current.failure)
    throw new Error(t("execution.installRunning"));
  const { report, publish } = await installWhileShowingStages(installation);
  if (isComplete(report)) {
    installations.delete(target);
    showChangeEverywhere();
  } else {
    const { status, failedEngine, detail } = report;
    publish({ status, failedEngine, ...(detail ? { detail } : {}) });
  }
  announce(isComplete(report));
  return report;
}
