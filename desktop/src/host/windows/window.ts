import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function workspaceArgument(args: string[]) {
  const path = args.find((arg) => arg && !arg.startsWith("-"));
  return path?.startsWith("file:") ? fileURLToPath(path) : path;
}

export class WindowClosingError extends Error {}

export interface WindowIntent {
  workspace?: string;
  launchDirectory?: string;
  welcome: boolean;
  resume?: string;
}

export function launchIntent(args: string[], env: NodeJS.ProcessEnv): WindowIntent {
  const path = workspaceArgument(args) || env.CODEBUN_WORKSPACE;
  return {
    workspace: path ? resolve(path.startsWith("file:") ? fileURLToPath(path) : path) : undefined,
    launchDirectory: env.CODEBUN_LAUNCH_DIR ? resolve(env.CODEBUN_LAUNCH_DIR) : undefined,
    welcome: !!env.CODEBUN_WELCOME,
  };
}

export function newWindowIntent(workspace?: string, resume?: string): WindowIntent {
  return { workspace, resume, welcome: !workspace };
}
