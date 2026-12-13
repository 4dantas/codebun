import { delimiter } from "node:path";
import type { SessionOptions } from "../../domain/types";

export function sessionEnvironment(
  options: Pick<SessionOptions, "rtkDirectory">,
  environment = process.env,
): NodeJS.ProcessEnv {
  if (!options.rtkDirectory) return environment;
  const path = [options.rtkDirectory, environment.PATH]
    .filter(Boolean)
    .join(delimiter);
  return { ...environment, PATH: path };
}
