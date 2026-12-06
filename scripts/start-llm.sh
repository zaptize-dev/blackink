#!/usr/bin/env bash
set -euo pipefail

# Unified BlackInk LLM launcher used by blackink-ingine.service.
# Reads ~/.config/ingine/llm-backend.conf (default: LLM_BACKEND=inkling).
#   - inkling : runs native ingine-serve directly on :8090
#   - qwen4   : runs TabbyAPI (ExLlamaV3) on 127.0.0.1:8091 + llm-metrics-proxy.mjs on :8090
#               so /v1/*, /health, /metrics and /api/metrics work identically for both models.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF_FILE="${BLACKINK_LLM_CONF:-$HOME/.config/ingine/llm-backend.conf}"

LLM_BACKEND="inkling"
QWEN4_MODEL_NAME="Qwen4-35B-A3B-EXL3-16GB"
QWEN4_MAX_CONTEXT="163840"
TABBY_DIR="${HOME}/.local/share/blackink/tabbyAPI"
TABBY_CONFIG="${HOME}/.config/ingine/tabby-qwen4.yml"

if [[ -f "$CONF_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$CONF_FILE"
fi

case "${LLM_BACKEND}" in
  inkling|"")
    echo "[start-llm] Starting Inkling backend via ingine serve..."
    exec "${ROOT}/scripts/ingine" serve
    ;;

  qwen4)
    if [[ ! -x "${TABBY_DIR}/.venv/bin/python" ]]; then
      echo "[start-llm] ERROR: TabbyAPI/ExLlamaV3 venv not found at ${TABBY_DIR}/.venv" >&2
      echo "[start-llm] Run: bash ${ROOT}/scripts/install-qwen4.sh" >&2
      exit 1
    fi
    if [[ ! -f "${TABBY_CONFIG}" ]]; then
      echo "[start-llm] ERROR: TabbyAPI config not found at ${TABBY_CONFIG}" >&2
      echo "[start-llm] Run: bash ${ROOT}/scripts/install-qwen4.sh" >&2
      exit 1
    fi

    echo "[start-llm] Starting Qwen4 EXL3 backend (TabbyAPI :8091 + metrics proxy :8090)..."
    TABBY_PID=""
    PROXY_PID=""
    cleanup() {
      echo "[start-llm] Shutting down Qwen4 backend..."
      [[ -n "$PROXY_PID" ]] && kill -TERM "$PROXY_PID" 2>/dev/null || true
      [[ -n "$TABBY_PID" ]] && kill -TERM "$TABBY_PID" 2>/dev/null || true
      wait "$PROXY_PID" 2>/dev/null || true
      wait "$TABBY_PID" 2>/dev/null || true
    }
    trap cleanup EXIT INT TERM

    (
      cd "$TABBY_DIR"
      exec "${TABBY_DIR}/.venv/bin/python" main.py --config "${TABBY_CONFIG}"
    ) &
    TABBY_PID=$!

    NODE_BIN="$(command -v node || echo /usr/bin/node)"
    LLM_PROXY_HOST="${LLM_PROXY_HOST:-0.0.0.0}" \
    LLM_PROXY_PORT="${LLM_PROXY_PORT:-8090}" \
    LLM_UPSTREAM_URL="http://127.0.0.1:8091" \
    LLM_MODEL_ID="${QWEN4_MODEL_NAME}" \
    LLM_MAX_CONTEXT="${QWEN4_MAX_CONTEXT}" \
      "$NODE_BIN" "${ROOT}/scripts/llm-metrics-proxy.mjs" &
    PROXY_PID=$!

    wait -n "$TABBY_PID" "$PROXY_PID"
    exit $?
    ;;

  *)
    echo "[start-llm] ERROR: Unknown LLM_BACKEND='${LLM_BACKEND}' (expected 'inkling' or 'qwen4')" >&2
    exit 1
    ;;
esac
