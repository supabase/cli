#!/bin/sh
# Keeps vendor/effect at the Effect release the pnpm-workspace.yaml catalog pins.
# Usage: tools/vendor-effect.sh [sync|check]
set -eu

catalog_version=$(sed -nE 's/^  "effect": "([^"]+)"$/\1/p' pnpm-workspace.yaml)
if [ -z "$catalog_version" ]; then
  echo "Could not read the effect version from the pnpm-workspace.yaml catalog." >&2
  exit 1
fi

case "${1:-sync}" in
  sync)
    # A shallow fetch into this repository would mark it shallow, so fetch into a scratch one.
    scratch=$(mktemp -d)
    trap 'rm -rf "$scratch"' EXIT
    git -C "$scratch" init -q
    git -C "$scratch" fetch --depth 1 --no-tags https://github.com/Effect-TS/effect.git "refs/tags/effect@$catalog_version"
    git -C "$scratch" archive --prefix=vendor/effect/ -o "$scratch/effect.tar" FETCH_HEAD
    upstream_tree=$(git -C "$scratch" rev-parse "FETCH_HEAD^{tree}")

    git rm -rq --ignore-unmatch vendor/effect
    rm -rf vendor/effect
    tar -xf "$scratch/effect.tar"
    git add -A -f vendor/effect

    if [ "$(git write-tree --prefix=vendor/effect/)" != "$upstream_tree" ]; then
      echo "vendor/effect does not match the upstream effect@$catalog_version tree." >&2
      exit 1
    fi
    ;;
  check)
    vendored_version=$(sed -nE 's/^  "version": "([^"]+)",?$/\1/p' vendor/effect/packages/effect/package.json 2>/dev/null || true)
    if [ "$vendored_version" != "$catalog_version" ]; then
      echo "vendor/effect is Effect ${vendored_version:-(missing)}, but the catalog pins $catalog_version. Run \`pnpm vendor:effect\` and commit the result." >&2
      exit 1
    fi
    ;;
  *)
    echo "Usage: tools/vendor-effect.sh [sync|check]" >&2
    exit 2
    ;;
esac
