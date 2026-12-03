#!/usr/bin/env bash
set -euo pipefail

GATEWAY="${DICTATE_GATEWAY:-http://127.0.0.1:8080}"
API_KEY="${DICTATE_API_KEY:?Set DICTATE_API_KEY to an stt-scoped ai-lab API key}"
AUDIO_FILE="${1:?Usage: dictate-smoke-test.sh <path-to-audio-clip>}"

response=$(curl -s -w '\n%{http_code}' -X POST "$GATEWAY/v1/dictate" \
  -H "Authorization: Bearer $API_KEY" \
  -F "file=@$AUDIO_FILE")
status="${response##*$'\n'}"
body="${response%$'\n'*}"

if [[ "$status" != "200" ]]; then
  echo "dictate-smoke-test: HTTP $status" >&2
  echo "$body" >&2
  exit 1
fi

echo "$body" | python3 -c "import sys, json; print(json.load(sys.stdin)['text'])"
