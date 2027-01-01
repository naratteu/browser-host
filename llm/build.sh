#!/bin/sh
# Puts the generated files next to the page: the Portal connector, wllama and WebTorrent.
set -eu
cd "$(dirname "$0")"
GOOS=js GOARCH=wasm go build -buildvcs=false -trimpath -ldflags "-s -w" -o web/portal.wasm .
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" web/
npm ci --ignore-scripts --no-audit --no-fund
mkdir -p web/wllama
cp node_modules/@wllama/wllama/esm/index.min.js node_modules/@wllama/wllama/esm/wasm/wllama.wasm web/wllama/
cp node_modules/webtorrent/dist/webtorrent.min.js web/
