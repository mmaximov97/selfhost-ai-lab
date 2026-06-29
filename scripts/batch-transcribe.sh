#!/usr/bin/env bash
# Batch-transcribe audio/video files via the AI Lab async transcription endpoint.
#
# Usage:
#   export AI_LAB_API_KEY=ailab_xxx          # key with the `stt` scope (required)
#   export AI_LAB_GATEWAY=http://localhost:8080   # optional, this is the default
#   scripts/batch-transcribe.sh file1.mp4 "another file.m4a" ...
#
# For each input it extracts mono 16 kHz audio (ffmpeg), uploads to
# /v1/audio/transcriptions/async, polls the job, and writes <slug>.txt to
# OUTPUT_DIR (default: ./transcripts). Already-transcribed files are skipped.
set -euo pipefail

API_KEY="${AI_LAB_API_KEY:?set AI_LAB_API_KEY to an ailab_ key with the stt scope}"
GATEWAY="${AI_LAB_GATEWAY:-http://localhost:8080}"
MODEL="${AI_LAB_STT_MODEL:-Systran/faster-whisper-large-v3}"
LANGUAGE="${AI_LAB_STT_LANGUAGE:-ru}"
OUTPUT_DIR="${OUTPUT_DIR:-./transcripts}"
TMP_DIR="${TMP_DIR:-/tmp/ai-lab-transcribe}"

if [[ "$#" -eq 0 ]]; then
  echo "usage: $0 <file> [file ...]" >&2
  exit 2
fi

mkdir -p "$OUTPUT_DIR" "$TMP_DIR"

poll_job() {
  local job_id="$1"
  local out_file="$2"
  echo "  Polling job $job_id..."
  while true; do
    local result
    result=$(curl -sf "$GATEWAY/v1/jobs/$job_id" \
      -H "Authorization: Bearer $API_KEY" 2>/dev/null || echo '{"status":"error"}')
    local status
    status=$(echo "$result" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status','unknown'))" 2>/dev/null)
    case "$status" in
      succeeded)
        echo "$result" | python3 -c "
import sys, json
d = json.load(sys.stdin)
text = d.get('result', {}).get('text', '') if isinstance(d.get('result'), dict) else str(d.get('result', ''))
print(text)
" > "$out_file"
        echo "  Done → $out_file"
        return 0
        ;;
      failed)
        echo "  FAILED: $(echo "$result" | python3 -c "import sys,json; print(json.load(sys.stdin).get('error','?'))" 2>/dev/null)"
        return 1
        ;;
      *)
        echo "  Status: $status, waiting 30s..."
        sleep 30
        ;;
    esac
  done
}

for file in "$@"; do
  if [[ ! -f "$file" ]]; then
    echo "SKIP (not found): $file" >&2
    continue
  fi
  name=$(basename "$file")
  base="${name%.*}"
  slug=$(echo "$base" | sed 's/[^a-zA-Z0-9а-яА-ЯёЁ._-]/_/g')
  out_file="$OUTPUT_DIR/${slug}.txt"

  if [[ -f "$out_file" ]]; then
    echo "SKIP (already done): $name"
    continue
  fi

  echo ""
  echo "=== $name ==="

  # Extract audio (mono 16kHz — optimal for Whisper, much smaller than video)
  audio_file="$TMP_DIR/${slug}.wav"
  echo "  Extracting audio..."
  ffmpeg -i "$file" -vn -acodec pcm_s16le -ar 16000 -ac 1 "$audio_file" -y 2>/dev/null
  audio_size=$(du -sh "$audio_file" | cut -f1)
  echo "  Audio: $audio_size"

  # Upload to async endpoint
  echo "  Uploading..."
  response=$(curl -sf -X POST "$GATEWAY/v1/audio/transcriptions/async" \
    -H "Authorization: Bearer $API_KEY" \
    -F "model=$MODEL" \
    -F "language=$LANGUAGE" \
    -F "file=@$audio_file" 2>/dev/null)

  job_id=$(echo "$response" | python3 -c "import sys,json; print(json.load(sys.stdin)['id'])" 2>/dev/null)
  if [[ -z "$job_id" ]]; then
    echo "  ERROR: failed to create job. Response: $response"
    rm -f "$audio_file"
    continue
  fi

  poll_job "$job_id" "$out_file"
  rm -f "$audio_file"
done

echo ""
echo "All done. Transcripts in: $OUTPUT_DIR"
