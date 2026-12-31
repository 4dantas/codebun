import { autopilotEnabledKey } from "../../../../src/domain/autopilot/settings";
import { t } from "../../../../src/i18n/core";
import { autopilotController } from "../composition/autopilot-vms";
import { readPermissionMode } from "../computer-control/automatic-permissions";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { Handlers } from "../ports/host-ports";
import type { DesktopSession } from "../ports/session-port";

export function autopilotCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  controller = autopilotController,
) {
  const isEnabled = () => context.core.store.preference(autopilotEnabledKey) === "1";
  const listScreens = () => isEnabled()
    ? [context.core, ...[...context.parked.values()].map((parked) => parked.core)].flatMap((core) => core.autopilot?.states() ?? [])
    : [];
  const ownsScreen = (screenId: string) => listScreens().some((screen) => screen.id === screenId);
  return {
    autopilotFrame: ({ screenId, after }) => ownsScreen(screenId) ? controller.frame(screenId, after) : { state: "closed" },
    autopilotInput: async ({ screenId, input }) => {
      if (ownsScreen(screenId)) await controller.input(screenId, input);
    },
    autopilotSet: async ({ screenId, action }) => {
      if (ownsScreen(screenId)) await controller.set(screenId, action);
    },
    autopilotAnswer: (answer) => {
      if (listScreens().some((screen) => screen.permission?.id === answer.id))
        controller.answer(answer.id, answer.allow === true, readPermissionMode(answer));
    },
    autopilotSetup: () => controller.setup(),
    autopilotInstall: ({ allowsSharedKernel } = {}) => {
      if (!isEnabled()) throw new Error(t("autopilot.unavailable"));
      return controller.install({ allowsSharedKernel: allowsSharedKernel === true });
    },
    autopilotUninstall: () => controller.uninstall(),
  } satisfies Partial<Handlers>;
}
