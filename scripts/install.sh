#!/bin/sh
set -eu

base='@@BASE@@'
version='@@VERSION@@'
install_sha='@@INSTALL_SHA256@@'

os_name=$(uname -s)
machine=$(uname -m)
case "$os_name" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) printf 'Unsupported platform: %s (Eevee supports Linux and macOS).\n' "$os_name" >&2; exit 1 ;;
esac
case "$machine" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) printf 'Unsupported architecture: %s.\n' "$machine" >&2; exit 1 ;;
esac
if [ "$os" = linux ]; then
  case "$(getconf GNU_LIBC_VERSION 2>/dev/null || true)" in
    glibc*) ;;
    *) printf 'Unsupported Linux libc: Eevee requires glibc (musl is not supported).\n' >&2; exit 1 ;;
  esac
fi
target="$os-$arch"
case "$target" in
  linux-x64) runtime_sha='@@RUNTIME_linux-x64@@' ;;
  linux-arm64) runtime_sha='@@RUNTIME_linux-arm64@@' ;;
  darwin-x64) runtime_sha='@@RUNTIME_darwin-x64@@' ;;
  darwin-arm64) runtime_sha='@@RUNTIME_darwin-arm64@@' ;;
  *) printf 'Unsupported target: %s.\n' "$target" >&2; exit 1 ;;
esac

if ! command -v curl >/dev/null 2>&1; then
  printf 'curl is required to download Eevee.\n' >&2
  exit 1
fi
if ! command -v tar >/dev/null 2>&1; then
  printf 'tar is required to unpack the Eevee runtime.\n' >&2
  exit 1
fi

umask 077
tmp=$(mktemp -d "${TMPDIR:-/tmp}/eevee-install.XXXXXX")
tmp=$(CDPATH='' cd -- "$tmp" && pwd -P)
trap 'rm -rf "$tmp"' 0
trap 'exit 1' HUP INT TERM

archive="$tmp/runtime-$target.tar.gz"
install_mjs="$tmp/install.mjs"
curl -fsSL --proto '=https' --proto-redir '=https' -o "$install_mjs" "$base/install.mjs"
curl -fsSL --proto '=https' --proto-redir '=https' -o "$archive" "$base/runtime-$target.tar.gz"

verify_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    checksum_output=$(sha256sum "$1")
  elif command -v shasum >/dev/null 2>&1; then
    checksum_output=$(shasum -a 256 "$1")
  else
    printf 'Neither sha256sum nor shasum is available to verify downloads.\n' >&2
    return 1
  fi
  checksum=${checksum_output%% *}
  if [ "$checksum" != "$2" ]; then
    printf 'SHA256 verification failed for %s.\n' "$1" >&2
    return 1
  fi
}
verify_sha256 "$install_mjs" "$install_sha"
verify_sha256 "$archive" "$runtime_sha"

runtime_dir="$tmp/runtime"
mkdir "$runtime_dir"
tar -xzf "$archive" -C "$runtime_dir"
node_bin="$runtime_dir/node"
if [ ! -f "$node_bin" ]; then
  printf 'Runtime archive did not contain node at its root.\n' >&2
  exit 1
fi

if [ "${EEVEE_INSTALL_DIR:-}" ]; then
  prefix=$EEVEE_INSTALL_DIR
else
  if [ -z "${HOME:-}" ]; then
    printf 'HOME is not set; set EEVEE_INSTALL_DIR to an absolute install directory.\n' >&2
    exit 1
  fi
  prefix="$HOME/.local/share/eevee"
fi
case "$prefix" in
  /*) ;;
  *) prefix="$(pwd -P)/$prefix" ;;
esac

unset NODE_OPTIONS NODE_PATH
"$node_bin" "$install_mjs" "$prefix" "$version" "$archive"

bin_dir="$prefix/bin"
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) PATH="$bin_dir:$PATH"; export PATH ;;
esac

if [ "${EEVEE_NO_MODIFY_PATH:-}" != "1" ]; then
  escaped_bin=$(printf '%s' "$bin_dir" | sed 's/[\\$`"]/\\&/g')
  path_line=$(printf "case \":\$PATH:\" in *\":%s:\"*) ;; *) export PATH=\"%s:\$PATH\" ;; esac" "$escaped_bin" "$escaped_bin")
  rc_file=
  case "${SHELL:-}" in
    */zsh) if [ -n "${HOME:-}" ]; then rc_file="$HOME/.zshrc"; fi ;;
    */bash) if [ -n "${HOME:-}" ]; then rc_file="$HOME/.bashrc"; fi ;;
    */sh|*/dash) if [ -n "${HOME:-}" ]; then rc_file="$HOME/.profile"; fi ;;
  esac
  if [ -n "$rc_file" ]; then
    if ! grep -Fqx "$path_line" "$rc_file" >/dev/null 2>&1; then
      if ! printf '\n%s\n' "$path_line" >> "$rc_file"; then
        printf 'Could not update %s. Add this line to your shell profile:\n  %s\n' "$rc_file" "$path_line" >&2
        rc_file=
      fi
    fi
    if [ -n "$rc_file" ]; then
      printf 'Added %s to PATH in %s. Restart your terminal or run:\n  %s\n' "$bin_dir" "$rc_file" "$path_line"
    fi
  else
    printf 'Automatic PATH profile updates are unavailable. Add this directory to PATH manually:\n  %s\n' "$bin_dir" >&2
    printf "For this terminal: export PATH=\"%s:\$PATH\"\n" "$escaped_bin" >&2
  fi
fi

printf 'Eevee %s installed to %s\n' "$version" "$prefix"
