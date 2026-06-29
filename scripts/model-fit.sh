#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/model-fit.sh [options]

Recommend llama.cpp-compatible models for the current or simulated machine by
wrapping llmfit recommend --json.

Options:
  --memory <size>       Override GPU VRAM, for example 6G for GTX 1660
  --ram <size>          Override system RAM, for example 32G
  --cpu-cores <count>   Override CPU core/thread count used by llmfit
  --max-context <n>     Context cap for memory estimation (default: 8192)
  --limit <n>           Number of recommendations (default: 5)
  --runtime <name>      Runtime passed to --force-runtime (default: llamacpp)
  --use-case <name>     general, coding, reasoning, chat, multimodal, embedding
                        (default: coding)
  --json                No-op; JSON output is always enabled for scripting
  -h, --help            Show this help

Environment:
  LLMFIT_BIN            llmfit executable name or path (default: llmfit)

Example:
  scripts/model-fit.sh --memory 6G --ram 32G --cpu-cores 12 --limit 5
USAGE
}

die() {
  printf 'model-fit: %s\n' "$*" >&2
  exit 2
}

missing_llmfit() {
  cat >&2 <<'MSG'
llmfit is not installed.

Install options:
  curl -fsSL https://llmfit.axjns.dev/install.sh | sh
  curl -fsSL https://llmfit.axjns.dev/install.sh | sh -s -- --local
  brew install AlexsJones/llmfit/llmfit
  uv tool install -U llmfit

Then rerun scripts/model-fit.sh.
MSG
  exit 127
}

require_value() {
  local option="$1"
  local value="${2:-}"
  if [[ -z "$value" ]]; then
    die "$option requires a value"
  fi
}

llmfit_bin="${LLMFIT_BIN:-llmfit}"
memory=""
ram=""
cpu_cores=""
max_context="8192"
limit="5"
runtime="llamacpp"
use_case="coding"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --memory)
      require_value "$1" "${2:-}"
      memory="$2"
      shift 2
      ;;
    --memory=*)
      memory="${1#*=}"
      shift
      ;;
    --ram)
      require_value "$1" "${2:-}"
      ram="$2"
      shift 2
      ;;
    --ram=*)
      ram="${1#*=}"
      shift
      ;;
    --cpu-cores)
      require_value "$1" "${2:-}"
      cpu_cores="$2"
      shift 2
      ;;
    --cpu-cores=*)
      cpu_cores="${1#*=}"
      shift
      ;;
    --max-context)
      require_value "$1" "${2:-}"
      max_context="$2"
      shift 2
      ;;
    --max-context=*)
      max_context="${1#*=}"
      shift
      ;;
    --limit)
      require_value "$1" "${2:-}"
      limit="$2"
      shift 2
      ;;
    --limit=*)
      limit="${1#*=}"
      shift
      ;;
    --runtime)
      require_value "$1" "${2:-}"
      runtime="$2"
      shift 2
      ;;
    --runtime=*)
      runtime="${1#*=}"
      shift
      ;;
    --use-case)
      require_value "$1" "${2:-}"
      use_case="$2"
      shift 2
      ;;
    --use-case=*)
      use_case="${1#*=}"
      shift
      ;;
    --json)
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

if ! command -v "$llmfit_bin" >/dev/null 2>&1; then
  missing_llmfit
fi

cmd=("$llmfit_bin")
if [[ -n "$memory" ]]; then
  cmd+=("--memory=$memory")
fi
if [[ -n "$ram" ]]; then
  cmd+=("--ram=$ram")
fi
if [[ -n "$cpu_cores" ]]; then
  cmd+=("--cpu-cores=$cpu_cores")
fi

cmd+=(
  "--max-context=$max_context"
  "recommend"
  "--json"
  "--force-runtime"
  "$runtime"
  "--use-case"
  "$use_case"
  "--limit"
  "$limit"
)

exec "${cmd[@]}"
