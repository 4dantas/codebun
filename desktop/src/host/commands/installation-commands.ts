import { trackInstallation } from "../execution/installations";
import { listMachines } from "../execution/preferences";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import type { HostCommandsContext } from "../ports/host-command-context";

export type BackgroundInstallation<Report extends { status: string }> = Omit<
  Parameters<typeof trackInstallation<Report>>[0],
  "target" | "announce"
>;

export function installInBackground<
  Session extends DesktopSession,
  Report extends { status: string },
>(
  context: HostCommandsContext<Session>,
  target: string | undefined,
  installation: BackgroundInstallation<Report>,
) {
  const environment =
    listMachines().find((machine) => machine.id === target)?.name ?? t("execution.thisComputer");
  return trackInstallation({
    ...installation,
    target: target ?? "local",
    announce: (isComplete) =>
      isComplete
        ? context.toast("info", t("execution.installed", { environment }))
        : context.toast("error", t("execution.installFailed", { environment })),
  });
}
