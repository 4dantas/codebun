#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
shared_build_directory=${CARGO_BUILD_BUILD_DIR:-$HOME/.cache/codebun-native/target}
mkdir -p "$shared_build_directory" .out
build_mode=${1:-build}
case $build_mode in
  build) cargo_command=(cargo build -j 4); binary_copy_paths="debug/codebun-ui .out/codebun-ui" ;;
  release) cargo_command=(cargo build --release -j 4); binary_copy_paths="release/codebun-ui .out/codebun-ui-release" ;;
  test) shift; cargo_command=(cargo test -j 4 "$@"); binary_copy_paths="" ;;
  *) echo "usage: $0 [build|release|test ...]" >&2; exit 2 ;;
esac
# shellcheck disable=SC2016
exec flock "$shared_build_directory/.build.lock" bash -c '
  set -euo pipefail
  shared_build_directory=$1 binary_copy_paths=$2 build_mode=$3; shift 3
  last_built_worktree_file="$shared_build_directory/.last-tree-$build_mode"
  if [ "$(cat "$last_built_worktree_file" 2>/dev/null)" != "$PWD" ]; then
    find src -name "*.rs" -exec touch {} +
    echo "$PWD" > "$last_built_worktree_file"
  fi
  systemd-run --user --scope -q -p MemoryMax=6G -p MemorySwapMax=0 \
    env PATH=/usr/bin:$PATH CARGO_BUILD_BUILD_DIR="$shared_build_directory" CARGO_TARGET_DIR="$PWD/target" "$@"
  if [ -n "$binary_copy_paths" ]; then set -- $binary_copy_paths; cp "target/$1" "$2"; echo "$PWD/$2"; fi
' build "$shared_build_directory" "$binary_copy_paths" "$build_mode" "${cargo_command[@]}"
