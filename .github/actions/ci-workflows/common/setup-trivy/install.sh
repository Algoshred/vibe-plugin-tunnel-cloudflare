#!/usr/bin/env bash
set -euo pipefail

readonly version=0.70.0
: "${RUNNER_TEMP:?RUNNER_TEMP is required}" "${GITHUB_PATH:?GITHUB_PATH is required}"

if [[ "$(uname -s)" != Linux ]]; then
  echo "::error::The pinned Trivy installer requires a Linux runner." >&2
  exit 1
fi

# Hashes from the official v0.70.0 release asset manifest.
case "$(uname -m)" in
  x86_64)
    platform=64bit
    checksum=8b4376d5d6befe5c24d503f10ff136d9e0c49f9127a4279fd110b727929a5aa9
    ;;
  aarch64 | arm64)
    platform=ARM64
    checksum=2f6bb988b553a1bbac6bdd1ce890f5e412439564e17522b88a4541b4f364fc8d
    ;;
  *)
    echo "::error::Unsupported Linux architecture for the pinned Trivy release." >&2
    exit 1
    ;;
esac

install_dir=$(mktemp -d "$RUNNER_TEMP/boff-trivy.XXXXXX")
trap 'rm -rf -- "$install_dir"' EXIT
archive="$install_dir/trivy.tar.gz"
url="https://github.com/aquasecurity/trivy/releases/download/v${version}/trivy_${version}_Linux-${platform}.tar.gz"

curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --connect-timeout 15 --max-time 180 --retry 2 --output "$archive" -- "$url"
printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --strict
tar --extract --gzip --file "$archive" --directory "$install_dir" --no-same-owner --no-same-permissions trivy
if [[ ! -f "$install_dir/trivy" || ! -x "$install_dir/trivy" || -L "$install_dir/trivy" ]]; then
  echo "::error::The verified archive did not contain a regular Trivy executable." >&2
  exit 1
fi

reported=$("$install_dir/trivy" --version)
if [[ "${reported%%$'\n'*}" != "Version: $version" ]]; then
  echo "::error::The verified Trivy archive did not report the pinned version." >&2
  exit 1
fi

rm -- "$archive"
printf '%s\n' "$install_dir" >> "$GITHUB_PATH"
trap - EXIT
