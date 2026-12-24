import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { availableParallelism } from "node:os";
import { createAgentTemporaryDirectory } from "./agent-scope";

const BUILD_PROGRAMS = ["cargo", "go", "make", "vitest", "jest", "npm", "pnpm", "yarn", "bun"];
const COALESCE_SECONDS = 0.012;
const MAX_PRESSURE_WAIT_SECONDS = 30;
const PRESSURE_EXPIRY_SECONDS = 12;
const PROGRAM_MODE = 0o700;

function buildLauncher(parallelism: number) {
  return `#!/bin/bash
program=\${0##*/}
directory=\${0%/*}
registry=\${directory%/*}
search=":\$PATH:"
search=\${search//:"$directory":/:}
search=\${search#:}
search=\${search%:}
executable=\$(PATH="$search" type -P "$program") || exit 127
case "$program:$1" in
  cargo:build|cargo:b|cargo:check|cargo:c|cargo:test|cargo:t|cargo:clippy|cargo:bench|cargo:run|cargo:install) ;;
  go:build|go:test|go:install|go:run|go:vet) ;;
  make:--version|make:--help|make:-v) exec "$executable" "$@" ;;
  make:*|jest:*|vitest:*|npm:ci|pnpm:ci|yarn:ci|bun:ci|npm:install|pnpm:install|yarn:install|bun:install) ;;
  *) exec "$executable" "$@" ;;
esac
if [[ -n "$CODEBUN_BUILD_PARENT" && -d "/proc/$CODEBUN_BUILD_PARENT" ]]; then exec "$executable" "$@"; fi
has_pressure() {
  local expires
  [[ -f "$registry/pressure" ]] && read -r expires < "$registry/pressure" && (( expires > EPOCHSECONDS ))
}
while has_pressure && (( SECONDS < ${MAX_PRESSURE_WAIT_SECONDS} )); do /bin/sleep 1; done
if ! : > "$registry/running/$$"; then exec "$executable" "$@"; fi
/bin/sleep ${COALESCE_SECONDS}
active=0
for marker in "$registry"/running/*; do
  owner=\${marker##*/}
  if [[ -d "/proc/$owner" ]]; then ((active+=1)); else /bin/rm -f -- "$marker"; fi
done
export CODEBUN_BUILD_PARENT=$$
if (( active <= 1 )) && ! has_pressure; then exec "$executable" "$@"; fi
workers=$(( ${parallelism} / (active > 0 ? active : 1) ))
if (( workers < 1 )) || has_pressure; then workers=1; fi
case "$program" in
  cargo) export CARGO_BUILD_JOBS=\${CARGO_BUILD_JOBS:-$workers} ;;
  go) export GOMAXPROCS=\${GOMAXPROCS:-$workers} ;;
  make)
    case " $* " in
      *" -j"*|*" --jobs"*) ;;
      *) if [[ -z "$MAKEFLAGS" && -z "$MFLAGS" ]]; then export MAKEFLAGS="-j$workers"; fi ;;
    esac ;;
  bun)
    case " $* " in
      *" --concurrent-scripts"*|*" --help "*|*" --version "*) ;;
      *) set -- "$@" "--concurrent-scripts=$workers" ;;
    esac ;;
  jest|vitest)
    case " $* " in
      *" --maxWorkers"*|*" -w"*|*" --runInBand"*|*" -i "*|*" --no-file-parallelism"*|*" --help "*|*" --version "*) ;;
      *) set -- "--maxWorkers=$workers" "$@" ;;
    esac ;;
  *) export npm_config_jobs=\${npm_config_jobs:-$workers} ;;
esac
exec "$executable" "$@"
`;
}

export class BuildBudget {
  private directories = new Map<string, string>();
  private readonly registry: string;

  constructor(private parallelism = availableParallelism()) {
    this.registry = createAgentTemporaryDirectory();
    mkdirSync(join(this.registry, "running"));
  }

  environment(environment: NodeJS.ProcessEnv) {
    const path = environment.PATH;
    if (!path || path.includes(this.registry)) return environment;
    const programs = BUILD_PROGRAMS.filter((name) => Bun.which(name, { PATH: path }));
    if (!programs.length) return environment;
    const key = programs.join(",");
    let directory = this.directories.get(key);
    if (!directory) {
      directory = join(this.registry, String(this.directories.size));
      mkdirSync(directory, { recursive: true });
      for (const name of programs)
        writeFileSync(join(directory, name), buildLauncher(this.parallelism), { mode: PROGRAM_MODE });
      this.directories.set(key, directory);
    }
    return { ...environment, PATH: directory + ":" + path };
  }

  activeBuilds() {
    try {
      return new Set(readdirSync(join(this.registry, "running")).map(Number));
    } catch {
      return new Set<number>();
    }
  }

  setPressure(isCritical: boolean) {
    const path = join(this.registry, "pressure");
    if (isCritical) writeFileSync(path, String(Math.floor(Date.now() / 1000) + PRESSURE_EXPIRY_SECONDS) + "\n");
    else if (existsSync(path)) rmSync(path, { force: true });
  }

  close() {
    try {
      rmSync(this.registry, { recursive: true, force: true });
    } catch {}
  }
}

let sharedBudget: BuildBudget | undefined;

export function budgetBuilds(environment: NodeJS.ProcessEnv) {
  if (process.platform !== "linux" || !existsSync("/bin/bash") || !existsSync("/proc/self")) return environment;
  try {
    if (!sharedBudget) {
      sharedBudget = new BuildBudget();
      process.once("exit", () => sharedBudget?.close());
    }
    return sharedBudget.environment(environment);
  } catch {
    return environment;
  }
}

export function activeBuilds() {
  return sharedBudget?.activeBuilds() ?? new Set<number>();
}

export function setBuildPressure(isCritical: boolean) {
  try {
    sharedBudget?.setPressure(isCritical);
  } catch {}
}
