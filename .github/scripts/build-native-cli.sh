#!/usr/bin/env bash
set -euo pipefail

pkg="${1:?expected a CLI platform package}"
binary="./packages/$pkg/bin/supabase"
export SUPABASE_NO_UPDATE_NOTIFIER=1 SUPABASE_TELEMETRY_DISABLED=1

if [[ "$pkg" == *-musl ]]; then
  # pnpm's global virtual store links point outside the checkout. Preserve their absolute paths.
  store="$(pnpm store path --silent)"
  image="oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645"
  alpine=(docker run --rm --network none --user "$(id -u):$(id -g)" -e HOME=/tmp
    --mount "type=bind,src=$PWD,dst=$PWD" --workdir "$PWD"
    --mount "type=bind,src=$store,dst=$store,readonly")
  if [[ "$("${alpine[@]}" "$image" bun --version)" != "$(<.bun-version)" ]]; then
    echo "Update the pinned Alpine image to match .bun-version" >&2
    exit 1
  fi
  "${alpine[@]}" -e POSTHOG_API_KEY -e POSTHOG_ENDPOINT "$image" \
    bun apps/cli/scripts/build.ts --version "$VERSION" --native "$pkg"
  actual=$("${alpine[@]}" -e SUPABASE_NO_UPDATE_NOTIFIER -e SUPABASE_TELEMETRY_DISABLED \
    --entrypoint "$PWD/${binary#./}" "$image" --version)
else
  bun apps/cli/scripts/build.ts --version "$VERSION" --native "$pkg"
  case "$pkg" in
    cli-windows-*) binary+=.exe ;;
    cli-darwin-*)
      # AMFI can reject the linker signature. The packaging job signs the final distribution.
      codesign --force --sign - --identifier com.supabase.cli "$binary"
      ;;
  esac
  actual=$("$binary" --version)
fi

if [[ "${actual%$'\r'}" != "$VERSION" ]]; then
  echo "Expected $pkg version $VERSION, got $actual" >&2
  exit 1
fi
echo "Verified $pkg $VERSION"
