#!/usr/bin/env bash
# Capture documentation screenshots (Grafana dashboard + the built-in /docs site).
#
# Playwright + a headless Chromium are fetched on demand via npx — nothing is added
# to package.json. The relevant stack must be running first:
#
#   docker compose --profile observability up -d   # Grafana  (http://localhost:3000)
#   docker compose up -d gateway                    # /docs    (http://localhost:8080/docs)
#
# Usage:
#   scripts/capture-screenshots.sh [grafana|docs|all]    # default: all
#
# Common overrides (see scripts/capture-screenshots.mjs for the full list):
#   GRAFANA_USER=admin GRAFANA_PASS=secret scripts/capture-screenshots.sh grafana
set -euo pipefail

cd "$(dirname "$0")/.."

PW_VERSION="${PLAYWRIGHT_VERSION:-1.48.0}"
TARGET="${1:-all}"

# Install Playwright into the local node_modules without touching package.json
# (node_modules is gitignored). ESM `import "playwright"` resolves from here.
if ! node -e "require.resolve('playwright')" >/dev/null 2>&1; then
  echo "→ installing playwright@${PW_VERSION} (local, --no-save) ..."
  npm install --no-save --no-audit --no-fund "playwright@${PW_VERSION}"
fi

echo "→ ensuring Chromium ..."
npx playwright install chromium

echo "→ capturing (${TARGET}) ..."
node scripts/capture-screenshots.mjs "${TARGET}"

echo "✓ done — see docs/images/"
