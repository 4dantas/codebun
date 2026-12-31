import type { AutopilotSetup } from "../../contracts/autopilot";
import { autopilotRecipe, guestLaunchArguments } from "../../../autopilot/recipe";
import { createAutopilotController } from "../autopilot/controller";
import { createScreenVms } from "../autopilot/vm";
import { isCodeBunPort } from "./codebun-ports";

export { isCodeBunPort };

export const screenVms = createScreenVms({
  recipe: autopilotRecipe,
  launchArguments: guestLaunchArguments,
  isCodeBunPort,
});
export const autopilotController = createAutopilotController(screenVms);

let initialization: Promise<AutopilotSetup> | undefined;

export function initializeAutopilot() {
  return initialization ??= screenVms.removeLeftovers()
    .catch((failure) => console.error("Autopiloto cleanup:", failure))
    .then(() => autopilotController.prepare());
}
