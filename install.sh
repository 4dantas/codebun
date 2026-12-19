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
if [ ! -x "$2" ]; then
  printf '%s\n' 'CodeBun Desktop is not installed.' >&2
  exit 127
fi
if [ "\$#" -eq 0 ]; then
  set -- .
fi
nohup "$2" "\$@" </dev/null >/dev/null 2>&1 &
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

finish_macos_install() {
  if [ -d "$download_dir/previous" ] && [ ! -e "$app_dir" ]; then
    mv "$download_dir/previous" "$app_dir" || fail "restore the previous app from $download_dir/previous"
  fi
  rm -rf "$download_dir"
}

install_macos() {
  archive=CodeBun-macos-arm64.zip
  app_dir=$HOME/Applications/CodeBun.app
  command -v shasum >/dev/null 2>&1 || fail "shasum is required"
  command -v ditto >/dev/null 2>&1 || fail "ditto is required"
  mkdir -p "$HOME/Applications" "$bin_dir" "$share_dir/codebun"
  download_dir=$(mktemp -d "$HOME/Applications/.codebun.XXXXXX")
  trap finish_macos_install EXIT
  download SHA256SUMS
  download "$archive"
  expected=$(awk -v archive="$archive" '$2 == archive {print $1}' "$download_dir/SHA256SUMS")
  [ "${#expected}" -eq 64 ] || fail "missing or invalid checksum for $archive"
  actual=$(shasum -a 256 "$download_dir/$archive")
  [ "${actual%% *}" = "$expected" ] || fail "checksum mismatch, nothing was installed"
  ditto -x -k "$download_dir/$archive" "$download_dir/unpacked"
  bundle=$download_dir/unpacked/CodeBun.app
  for binary in MacOS/CodeBun MacOS/bun Resources/app/native/codebun-ui; do
    [ -x "$bundle/Contents/$binary" ] || fail "invalid bundle, missing executable $binary"
  done
  if [ -e "$app_dir" ]; then
    [ -x "$app_dir/Contents/MacOS/CodeBun" ] || fail "unexpected application at $app_dir"
    mv "$app_dir" "$download_dir/previous"
  fi
  mv "$bundle" "$app_dir"
  write_cbun "$share_dir/codebun/cbun" "$app_dir/Contents/MacOS/CodeBun"
  ln -sf "$share_dir/codebun/cbun" "$bin_dir/cbun"
  printf 'CodeBun installed in %s\nRun %s in your project folder.\n' "$app_dir" "$bin_dir/cbun"
}

case "$app_dir" in *[\"\`\$\\]*) fail "$app_dir has characters a launcher cannot hold" ;; esac
command -v curl >/dev/null 2>&1 || fail "curl is required"
case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) install_macos; exit 0 ;;
  Linux/x86_64) ;;
  *) fail "no prebuilt package for $(uname -s) $(uname -m). Build from source: https://github.com/4dantas/codebun#install" ;;
esac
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
write_cbun "$app_dir/cbun" "$app_dir/codebun"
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
