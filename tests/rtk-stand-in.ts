import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function fakeRtk(directory: string, name = "rtk") {
  const path = join(directory, name);
  await writeFile(
    path,
    `#!/bin/sh
echo "$*" >> "$0.calls"
case "$1" in
  --version) echo "rtk 9.9.9" ;;
  rewrite) exit 0 ;;
  gain) echo '{"summary":{"total_saved":1500,"avg_savings_pct":41.6}}' ;;
  init) echo "configured: $*" ;;
  hook)
    pwd > "$0.cwd"
    input=$(cat)
    case "$input" in
      *'"command":"git status"'*) echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"RTK auto-rewrite","updatedInput":{"command":"rtk git status"}}}' ;;
      *broken*) echo 'not json'; exit 1 ;;
    esac ;;
esac
`,
  );
  await chmod(path, 0o755);
  return path;
}
