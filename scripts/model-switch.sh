#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage:
  scripts/model-switch.sh --list
  scripts/model-switch.sh [options] <model-name-or-pattern>

Switch the active llama.cpp GGUF model by updating models/llm/active.gguf.

Options:
  --models-dir <path>   Directory containing GGUF files (default: models/llm)
  --active-name <name>  Active symlink filename (default: active.gguf)
  --dry-run             Show what would change without updating the symlink
  --no-restart          Do not restart the llama Compose service
  --list                List available GGUF models
  -h, --help            Show this help

Examples:
  scripts/model-switch.sh --list
  scripts/model-switch.sh qwen3-4b
  scripts/model-switch.sh --dry-run qwen2.5-coder-7b
USAGE
}

die() {
  printf 'model-switch: %s\n' "$*" >&2
  exit 2
}

require_value() {
  local option="$1"
  local value="${2:-}"
  if [[ -z "$value" ]]; then
    die "$option requires a value"
  fi
}

models_dir="models/llm"
active_name="active.gguf"
dry_run=false
restart=true
list=false
query=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --models-dir)
      require_value "$1" "${2:-}"
      models_dir="$2"
      shift 2
      ;;
    --models-dir=*)
      models_dir="${1#*=}"
      shift
      ;;
    --active-name)
      require_value "$1" "${2:-}"
      active_name="$2"
      shift 2
      ;;
    --active-name=*)
      active_name="${1#*=}"
      shift
      ;;
    --dry-run)
      dry_run=true
      shift
      ;;
    --no-restart)
      restart=false
      shift
      ;;
    --list)
      list=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      die "unknown option: $1"
      ;;
    *)
      if [[ -n "$query" ]]; then
        die "only one model name or pattern can be provided"
      fi
      query="$1"
      shift
      ;;
  esac
done

if [[ ! -d "$models_dir" ]]; then
  die "models directory not found: $models_dir"
fi

shopt -s nullglob
models=()
for path in "$models_dir"/*.gguf; do
  name="$(basename "$path")"
  if [[ "$name" == "$active_name" ]]; then
    continue
  fi
  models+=("$name")
done
shopt -u nullglob

if [[ "${#models[@]}" -eq 0 ]]; then
  die "no .gguf models found in $models_dir"
fi

if [[ "$list" == true ]]; then
  printf '%s\n' "${models[@]}" | sort
  exit 0
fi

if [[ -z "$query" ]]; then
  usage >&2
  exit 2
fi

target=""
query_base="$(basename "$query")"

if [[ "$query_base" == *.gguf && -f "$models_dir/$query_base" ]]; then
  target="$query_base"
elif [[ -f "$models_dir/$query_base.gguf" ]]; then
  target="$query_base.gguf"
else
  matches=()
  for name in "${models[@]}"; do
    if [[ "$name" == *"$query_base"* ]]; then
      matches+=("$name")
    fi
  done

  if [[ "${#matches[@]}" -eq 1 ]]; then
    target="${matches[0]}"
  elif [[ "${#matches[@]}" -gt 1 ]]; then
    printf 'model-switch: ambiguous model pattern: %s\n' "$query" >&2
    printf '%s\n' "${matches[@]}" | sort >&2
    exit 2
  fi
fi

if [[ -z "$target" ]]; then
  printf 'model-switch: model not found: %s\n' "$query" >&2
  printf 'available models:\n' >&2
  printf '%s\n' "${models[@]}" | sort >&2
  exit 2
fi

active_path="$models_dir/$active_name"
current=""
if [[ -L "$active_path" ]]; then
  current="$(readlink "$active_path")"
elif [[ -e "$active_path" ]]; then
  die "$active_path exists but is not a symlink"
fi

if [[ "$dry_run" == true ]]; then
  printf 'would switch active model: %s -> %s\n' "${current:-<none>}" "$target"
  exit 0
fi

lock_dir="$models_dir/.model-switch.lock"
if ! mkdir "$lock_dir" 2>/dev/null; then
  die "another model switch is already running"
fi
trap 'rmdir "$lock_dir"' EXIT

ln -sfn "$target" "$active_path"
printf 'active model: %s\n' "$target"

if [[ "$restart" == true ]]; then
  docker compose --profile models restart llama
fi
