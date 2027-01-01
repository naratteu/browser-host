#!/bin/sh
# Builds the patched wllama into engine/out. Needs git, Node and Docker, and takes a while the first time.
set -eu
cd "$(dirname "$0")"
here=$PWD
[ -d src ] || git clone https://github.com/ngxson/wllama src
cd src
git checkout -f dcf826b
git submodule update --init --force llama.cpp
git clean -fdq src cpp
git -C llama.cpp clean -fdq src
git apply "$here/wllama.patch"
git -C llama.cpp apply "$here/llama.cpp.patch"
npm ci --no-audit --no-fund
SKIP_COMPAT=1 ./scripts/build_wasm.sh
npm run build:glue
npm run build:worker
npm run build:tsup
npm run build:minified
mkdir -p "$here/out"
cp esm/index.min.js src/wasm/wllama.wasm "$here/out/"
