import { homedir } from "node:os";
import { join } from "node:path";

export function stateDirectory() {
  return (
    process.env.CODEBUN_STATE_DIR ||
    join(
      process.env.XDG_STATE_HOME || join(homedir(), ".local/state"),
      "codebun",
    )
  );
}
