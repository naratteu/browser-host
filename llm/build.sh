#!/bin/sh
# Puts the generated files next to the page: the Portal connector, wllama and WebTorrent.
set -eu
cd "$(dirname "$0")"
GOOS=js GOARCH=wasm go build -buildvcs=false -trimpath -ldflags "-s -w" -o web/portal.wasm .
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" web/
npm ci --ignore-scripts --no-audit --no-fund
mkdir -p web/wllama
# wllama with the patches in engine/, built by engine/build.sh
engine=https://github.com/naratteu/browser-host/releases/download/llm-engine-v1
for file in index.min.js wllama.wasm; do curl -fsSL -o "web/wllama/$file" "$engine/$file"; done
(cd web/wllama && shasum -a 256 -c ../../engine/SHA256SUMS)
cp node_modules/webtorrent/dist/webtorrent.min.js web/
