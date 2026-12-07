#!/bin/sh
set -eu
cd "$(dirname "$0")"
git submodule update --init -- chatgpt-devkit
npm ci --prefix chatgpt-devkit --workspace @siwc/local --workspace @siwc/paste-perfect --include-workspace-root --ignore-scripts --no-audit --no-fund
npm --prefix chatgpt-devkit run build -w @siwc/local
node chatgpt-devkit/node_modules/electron/install.js
