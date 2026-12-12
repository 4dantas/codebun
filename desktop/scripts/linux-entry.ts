export const windowClass = "CodeBun";

export function linuxEntry(appDirectory?: string) {
  if (appDirectory !== undefined && /["`$\\\n]/.test(appDirectory))
    throw new Error(`Caminho inválido para a entrada: ${appDirectory}`);
  const locatePackage = appDirectory === undefined
    ? 'launcher_path=$(realpath -- "$0") || exit 1\ninstall_dir=$(dirname -- "$launcher_path") || exit 1\n'
    : "";
  const locateInstall = appDirectory === undefined
    ? ""
    : '  install_dir=$(dirname -- "$(realpath -- "$0")")\n';
  const packageDirectory = appDirectory ?? "$install_dir";
  return `#!/bin/sh
${locatePackage}unset CODEBUN_LAUNCH_DIR
if [ "$#" -gt 0 ] && [ "\${1#-}" = "$1" ]; then
  case "$1" in
    /*) CODEBUN_WORKSPACE=$1 ;;
    *)  CODEBUN_WORKSPACE="$(pwd -L)/$1" ;;
  esac
  export CODEBUN_WORKSPACE
  unset CODEBUN_WELCOME
elif [ "$#" -eq 0 ] && [ -z "$CODEBUN_WELCOME" ] && [ -z "$CODEBUN_WORKSPACE" ]; then
${locateInstall}  case "$(pwd -P)" in
    "$install_dir"|"$install_dir"/*|"$HOME"|"$HOME"/bin|"$HOME"/.local/bin|/) ;;
    *) CODEBUN_LAUNCH_DIR=$(pwd -L); export CODEBUN_LAUNCH_DIR ;;
  esac
fi
CODEBUN_UI_APP_ID=\${CODEBUN_UI_APP_ID:-${windowClass}}
export CODEBUN_UI_APP_ID
exec "${packageDirectory}/bin/bun" "${packageDirectory}/Resources/app/bun/native.js" "$@"
`;
}

export function cbunEntry(launcher: string) {
  return `#!/bin/sh
if [ ! -x ${launcher} ]; then
  printf '%s\\n' 'CodeBun Desktop indisponível.' >&2
  exit 127
fi
if [ "$#" -eq 0 ]; then
  set -- .
fi
nohup ${launcher} "$@" </dev/null >/dev/null 2>&1 &
`;
}

export const workspaceMime = "application/x-code-workspace";
export const workspaceMimeXml = `<?xml version="1.0" encoding="UTF-8"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
  <mime-type type="${workspaceMime}">
    <comment>Code workspace</comment>
    <glob pattern="*.code-workspace"/>
  </mime-type>
</mime-info>
`;
