import { githubApiEnvironment, githubGitEnvironment } from "../github/account";
import { budgetBuilds } from "../process/build-budget";
import { delimiter } from "node:path";
import type { SessionOptions } from "../../domain/types";

export async function sessionEnvironment(
  options: Pick<SessionOptions, "rtkDirectory" | "githubAccount" | "bridge">,
  environment = process.env,
  resolveCredentials = githubApiEnvironment,
): Promise<NodeJS.ProcessEnv> {
  const account = options.githubAccount;
  if (account?.sessions) {
    const credentials = account.shareToken ? await resolveCredentials(account.login) : {};
    environment = { ...environment, ...githubGitEnvironment(account, environment), ...credentials };
  }
  if (options.bridge?.env.CODEBUN_CONTROL_SOCKET) environment = budgetBuilds(environment);
  if (!options.rtkDirectory) return environment;
  const path = [options.rtkDirectory, environment.PATH]
    .filter(Boolean)
    .join(delimiter);
  return { ...environment, PATH: path };
}
