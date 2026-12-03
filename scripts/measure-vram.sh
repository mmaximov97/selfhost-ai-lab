#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/measure-vram.sh <container> [label]

Measure a backend workload's two VRAM prices, in MiB, on this machine.

  peak     - max VRAM in flight. Decides admission; exceed it and the workload OOMs.
  retained - what is still held after it ends. Decides what the process occupies.

They can differ enormously: diarization on speaches peaks at ~4350 MiB but retains
~86, because speaches unloads its ONNX models afterwards. Sampling only after a
workload finishes measures retained and under-prices the peak by up to 50x — that
mistake is the reason this script polls.

Restarts <container> first so the workload is measured on a fresh process: a number
taken while another workload is resident is a collision figure, not a cost.

Measure at the LARGEST input the system permits — a 120s chunk for transcription
(the bound planChunks enforces), the longest text for tts. A number from a short
input is not a bound.

Arguments:
  <container>   Docker container name, e.g. ai-lab-speaches-1
  [label]       Workload label for the output line (default: workload)

Example:
  scripts/measure-vram.sh ai-lab-speaches-1 diarize
USAGE
}

used_mb() {
  nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | head -1 | tr -d ' '
}

[ "${1:-}" = "--help" ] && { usage; exit 0; }
[ -z "${1:-}" ] && { usage >&2; exit 2; }

container="$1"
label="${2:-workload}"
samples="$(mktemp)"
trap 'rm -f "${samples}"' EXIT

echo "Restarting ${container} for a fresh process..." >&2
docker restart "${container}" >/dev/null
sleep 15

before="$(used_mb)"
echo "Fresh process: ${before} MiB used." >&2
echo "Exercise the '${label}' workload NOW (largest input you support)." >&2
echo "Sampling every 0.3s. Press Enter once it has finished." >&2

# Poll while the workload runs. The peak is transient — sampling before and after
# would miss it entirely.
( while :; do used_mb; sleep 0.3; done ) > "${samples}" &
poller=$!
read -r _
kill "${poller}" 2>/dev/null || true
wait "${poller}" 2>/dev/null || true

peak="$(sort -n "${samples}" | tail -1)"
[ -z "${peak}" ] && peak="${before}"
sleep 3
after="$(used_mb)"

echo "${label},peak=$((peak - before)),retained=$((after - before))"
