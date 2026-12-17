#!/bin/sh
set -eu

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
local_cargo="$repo_root/.tools/cargo/bin/cargo"

if [ -x "$local_cargo" ]; then
  CARGO_HOME="$repo_root/.tools/cargo" RUSTUP_HOME="$repo_root/.tools/rustup" exec "$local_cargo" "$@"
else
  exec cargo "$@"
fi
