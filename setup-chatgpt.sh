#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Install the local history driver; no MySQL server or database is provisioned.
npm ci --include=optional --ignore-scripts --no-audit --no-fund
git submodule update --init -- chatgpt-devkit
npm ci --prefix chatgpt-devkit --workspace @siwc/local --workspace @siwc/paste-perfect --include-workspace-root --ignore-scripts --no-audit --no-fund
npm --prefix chatgpt-devkit run build -w @siwc/local
node setup-arena-parameters.mjs
node chatgpt-devkit/node_modules/electron/install.js
