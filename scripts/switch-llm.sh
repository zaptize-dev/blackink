#!/usr/bin/env bash
set -euo pipefail

# Switch active BlackInk LLM backend between 'inkling' and 'qwen4'.
# Usage:
#   blackink-llm status
#   blackink-llm inkling
#   blackink-llm qwen4

ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
CONF_DIR="${HOME}/.config/ingine"
CONF_FILE="${CONF_DIR}/llm-backend.conf"

current_backend() {
  if [[ -f "$CONF_FILE" ]]; then
    local val
    val="$(grep -E '^LLM_BACKEND=' "$CONF_FILE" | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" || true)"
    echo "${val:-inkling}"
  else
    echo "inkling"
  fi
}

cmd="${1:-status}"

case "$cmd" in
  status)
    echo "Configured backend : $(current_backend) ($CONF_FILE)"
    echo "Service status     : $(systemctl is-active blackink-ingine.service 2>/dev/null || echo unknown)"
    echo "Health (:8090)     : $(curl -sS --max-time 2 http://127.0.0.1:8090/health 2>/dev/null || echo unreachable)"
    ;;

  inkling|qwen4)
    if [[ "$cmd" == "qwen4" ]]; then
      if [[ ! -d "${ROOT}/models/Qwen4-35B-A3B-EXL3-16GB" ]] || [[ ! -x "${HOME}/.local/share/blackink/tabbyAPI/.venv/bin/python" ]]; then
        echo "ERROR: Qwen4 EXL3 is not installed yet. Run:" >&2
        echo "  bash ${ROOT}/scripts/install-qwen4.sh" >&2
        exit 1
      fi
    fi
    mkdir -p "$CONF_DIR"
    cat > "$CONF_FILE" <<EOF
LLM_BACKEND=${cmd}
QWEN4_MODEL_NAME=Qwen4-35B-A3B-EXL3-16GB
QWEN4_MAX_CONTEXT=131072
EOF
    chmod 600 "$CONF_FILE"
    echo "Switched LLM_BACKEND=${cmd}. Restarting blackink-ingine.service..."
    sudo systemctl restart blackink-ingine.service
    echo "Done! Waiting for :8090/health..."
    for _ in $(seq 1 45); do
      out="$(curl -sS --max-time 2 http://127.0.0.1:8090/health 2>/dev/null || true)"
      if echo "$out" | grep -q '"status":"ok"'; then
        echo "READY: $out"
        exit 0
      fi
      sleep 2
    done
    echo "Service restarted (still loading weights). Check: journalctl -u blackink-ingine.service -f"
    ;;

  *)
    echo "Usage: blackink-llm [status|inkling|qwen4]" >&2
    exit 1
    ;;
esac
