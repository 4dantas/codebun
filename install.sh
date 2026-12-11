#!/bin/sh
set -eu

release_url=${CODEBUN_RELEASE_URL:-https://github.com/4dantas/codebun/releases/latest/download}
icon_url=https://raw.githubusercontent.com/4dantas/codebun/main/assets/brand/png/codebun-icon-grafite-256.png
bin_dir=$HOME/.local/bin
share_dir=$HOME/.local/share
app_dir=$share_dir/codebun/desktop

fail() {
  printf 'CodeBun: %s\n' "$1" >&2
  exit 1
}

download() {
  printf 'Downloading %s\n' "$1"
  curl -fsSL "$release_url/$1" -o "$download_dir/$1" || fail "could not download $release_url/$1"
}

write_launcher() {
  printf '%s\n' '#!/bin/sh' >"$1"
  cat >>"$1" <<EOF
unset CODEBUN_LAUNCH_DIR
if [ "\$#" -gt 0 ] && [ "\${1#-}" = "\$1" ]; then
  case "\$1" in
    /*) CODEBUN_WORKSPACE=\$1 ;;
    *)  CODEBUN_WORKSPACE="\$(pwd -L)/\$1" ;;
  esac
  export CODEBUN_WORKSPACE
  unset CODEBUN_WELCOME
elif [ "\$#" -eq 0 ] && [ -z "\${CODEBUN_WELCOME:-}" ] && [ -z "\${CODEBUN_WORKSPACE:-}" ]; then
  case "\$(pwd -P)" in
    "$app_dir"|"$app_dir"/*|"\$HOME"|"\$HOME"/bin|"\$HOME"/.local/bin|/) ;;
    *) CODEBUN_LAUNCH_DIR=\$(pwd -L); export CODEBUN_LAUNCH_DIR ;;
  esac
fi
CODEBUN_UI_APP_ID=\${CODEBUN_UI_APP_ID:-CodeBun}
export CODEBUN_UI_APP_ID
exec "$app_dir/bin/bun" "$app_dir/Resources/app/bun/native.js" "\$@"
EOF
  chmod 755 "$1"
}

write_cbun() {
  printf '%s\n' '#!/bin/sh' >"$1"
  cat >>"$1" <<EOF
if [ ! -x "$app_dir/codebun" ]; then
  printf '%s\n' 'CodeBun Desktop is not installed.' >&2
  exit 127
fi
if [ "\$#" -eq 0 ]; then
  set -- .
fi
nohup "$app_dir/codebun" "\$@" </dev/null >/dev/null 2>&1 &
EOF
  chmod 755 "$1"
}

write_menu_entry() {
  mkdir -p "$share_dir/applications"
  cat >"$share_dir/applications/codebun.desktop" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=CodeBun
Comment=Agentic IDE for native Codex, Claude Code and Antigravity agents
Exec="$app_dir/codebun" %F
Icon=codebun
Terminal=false
StartupWMClass=CodeBun
Categories=Development;IDE;
EOF
  icon_dir=$share_dir/icons/hicolor/256x256/apps
  mkdir -p "$icon_dir"
  curl -fsSL "$icon_url" -o "$icon_dir/codebun.png" || printf 'CodeBun: no menu icon, %s did not download\n' "$icon_url" >&2
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$share_dir/applications" >/dev/null 2>&1 || true
  fi
}

[ "$(uname -s)/$(uname -m)" = Linux/x86_64 ] || fail "no prebuilt package for $(uname -s) $(uname -m). Build from source: https://github.com/4dantas/codebun#install"
case "$app_dir" in *[\"\`\$\\]*) fail "$app_dir has characters a launcher cannot hold" ;; esac
command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"

download_dir=$(mktemp -d)
trap 'rm -rf "$download_dir"' EXIT
download SHA256SUMS
download cb-linux-x64
download CodeBun-linux-x64.tar.gz
(cd "$download_dir" && sha256sum --check --ignore-missing --quiet SHA256SUMS) || fail "checksum mismatch, nothing was installed"

mkdir -p "$bin_dir" "$share_dir/codebun"
staged=$(mktemp -d "$share_dir/codebun/desktop.XXXXXX")
tar -xzf "$download_dir/CodeBun-linux-x64.tar.gz" -C "$staged"
rm -rf "$app_dir"
mv "$staged/CodeBun" "$app_dir"
rmdir "$staged"
write_launcher "$app_dir/codebun"
write_cbun "$app_dir/cbun"
ln -sf "$app_dir/cbun" "$bin_dir/cbun"

[ -e "$bin_dir/cb" ] && mv -f "$bin_dir/cb" "$bin_dir/cb.previous"
install -m 0755 "$download_dir/cb-linux-x64" "$bin_dir/cb"

write_menu_entry

printf '\nCodeBun installed in %s\n' "$app_dir"
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) printf 'Add %s to your PATH first:\n  export PATH="%s:$PATH"\n' "$bin_dir" "$bin_dir" ;;
esac
printf 'Then run cbun in a project folder, or open CodeBun from the app menu.\n'
printf 'Check your agents with: cb doctor\n'
