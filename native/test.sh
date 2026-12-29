#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
dir=$(mktemp -d ./.buncheck-XXXXXX)
trap 'rm -rf "$dir"' EXIT
for f in tests/*.test.ts; do
  sed "s/'cloudflare:test'/'..\\/native\\/fixture'/g;s/'vitest'/'bun:test'/g" "$f" > "$dir/case.test.ts"
  echo "$f"
  bun test --timeout 20000 "$dir/case.test.ts"
done
bun native/check.ts
