#!/bin/sh
set -eu

release_url=${CODEBUN_RELEASE_URL:-https://github.com/4dantas/codebun/releases/latest/download}
icon_url=https://raw.githubusercontent.com/4dantas/codebun/main/assets/brand/png/codebun-icon-grafite-256.png
bin_dir=$HOME/.local/bin
share_dir=$HOME/.local/share/codebun

fail() {
  printf 'CodeBun: %s\n' "$1" >&2
  exit 1
}

download() {
  printf 'Downloading %s\n' "$1"
  curl -fsSL "$release_url/$1" -o "$download_dir/$1" || fail "could not download $release_url/$1"
}

write_menu_entry() {
  mkdir -p "$HOME/.local/share/applications"
  cat >"$HOME/.local/share/applications/codebun.desktop" <<EOF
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
  icon_dir=$HOME/.local/share/icons/hicolor/256x256/apps
  mkdir -p "$icon_dir"
  curl -fsSL "$icon_url" -o "$icon_dir/codebun.png" || printf 'CodeBun: no menu icon, %s did not download\n' "$icon_url" >&2
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true
  fi
}

write_cbun_wrapper() {
  printf '%s\n' '#!/bin/sh' >"$1"
  printf 'launcher="$HOME/%s"\n' "${2#"$HOME"/}" >>"$1"
  cat >>"$1" <<'EOF'
if [ ! -x "$launcher" ]; then
  printf '%s\n' 'CodeBun Desktop is not installed.' >&2
  exit 127
fi
if [ "$#" -eq 0 ]; then
  set -- .
fi
nohup "$launcher" "$@" </dev/null >/dev/null 2>&1 &
EOF
  chmod 755 "$1"
}

verify_download() {
  if command -v sha256sum >/dev/null 2>&1; then
    checksum=$(sha256sum <"$download_dir/$1")
  else
    checksum=$(shasum -a 256 <"$download_dir/$1")
  fi
  grep -Fqx "${checksum%% *}  $1" "$download_dir/SHA256SUMS" || fail "checksum mismatch for $1"
}

clean_up_installation() {
  if [ "$installed" = no ] && { [ -e "$previous" ] || [ -L "$previous" ]; }; then
    if [ -e "$app_dir" ] || [ -L "$app_dir" ]; then
      mv "$app_dir" "$download_dir/failed" || fail "previous installation saved at $previous"
    fi
    mv "$previous" "$app_dir" || fail "previous installation saved at $previous"
  fi
  rm -rf "$download_dir"
}

command -v curl >/dev/null 2>&1 || fail "curl is required"
case "$(uname -s)/$(uname -m)" in
  Linux/x86_64)
    archive=CodeBun-linux-x64.tar.gz
    app_dir=$share_dir/desktop
    case "$app_dir" in *[\"\`\$\\]*) fail "$app_dir has characters a launcher cannot hold" ;; esac
    [ ! -d "$bin_dir/cb" ] || fail "$bin_dir/cb is a directory"
    package=CodeBun
    launcher=codebun
    runtime=bin/bun
    resources=Resources
    cbun_wrapper=$app_dir/cbun
    ;;
  Darwin/arm64)
    archive=CodeBun-macos-arm64.zip
    app_dir=$HOME/Applications/CodeBun.app
    if [ -e "$app_dir" ]; then
      [ -x "$app_dir/Contents/MacOS/CodeBun" ] || fail "unexpected application at $app_dir"
    fi
    package=CodeBun.app
    launcher=Contents/MacOS/CodeBun
    runtime=Contents/MacOS/bun
    resources=Contents/Resources
    cbun_wrapper=$share_dir/cbun
    ;;
  *) fail "no prebuilt package for $(uname -s) $(uname -m). Build from source: https://github.com/4dantas/codebun" ;;
esac

mkdir -p "$bin_dir" "$share_dir" "${app_dir%/*}"
[ ! -d "$bin_dir/cbun" ] || fail "$bin_dir/cbun is a directory"
download_dir=$(mktemp -d "${app_dir%/*}/.codebun-install.XXXXXXXX")
previous=$download_dir/previous
installed=no
trap clean_up_installation EXIT
trap 'exit 1' HUP INT TERM
download SHA256SUMS
download "$archive"
verify_download "$archive"

unpacked=$download_dir/unpacked
mkdir "$unpacked"
if [ "$archive" = CodeBun-linux-x64.tar.gz ]; then
  download cb-linux-x64
  verify_download cb-linux-x64
  tar -xzf "$download_dir/$archive" -C "$unpacked"
else
  ditto -x -k "$download_dir/$archive" "$unpacked"
fi
staged=$unpacked/$package
for executable in "$launcher" "$runtime" "$resources/app/native/codebun-ui"; do
  [ -f "$staged/$executable" ] && [ -x "$staged/$executable" ] || fail "missing executable: $executable"
done
[ -f "$staged/$resources/app/bun/native.js" ] || fail "missing application host"
write_cbun_wrapper "$download_dir/cbun" "$app_dir/$launcher"
if [ -e "$app_dir" ] || [ -L "$app_dir" ]; then
  mv "$app_dir" "$previous"
fi
mv "$staged" "$app_dir"
mv "$download_dir/cbun" "$cbun_wrapper"
ln -sf "$cbun_wrapper" "$bin_dir/cbun"
if [ "$package" = CodeBun ]; then
  if [ -e "$bin_dir/cb" ]; then
    cp -p "$bin_dir/cb" "$download_dir/cb.previous"
    mv -f "$download_dir/cb.previous" "$bin_dir/cb.previous"
  fi
  chmod 755 "$download_dir/cb-linux-x64"
  mv -f "$download_dir/cb-linux-x64" "$bin_dir/cb"
fi
installed=yes
if [ "$package" = CodeBun ]; then
  write_menu_entry
  printf 'Check your agents with: cb doctor\n'
fi

printf 'CodeBun installed in %s\n' "$app_dir"
case ":$PATH:" in
  *":$bin_dir:"*) printf 'Run cbun in any project folder.\n' ;;
  *) printf 'Add %s to your PATH, then run cbun in any project folder.\n' "$bin_dir" ;;
esac
