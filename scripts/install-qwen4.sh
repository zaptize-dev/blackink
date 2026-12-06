#!/usr/bin/env bash
set -euo pipefail

# Reproducible installer for Qwen4-35B-A3B-EXL3-16GB + ExLlamaV3 + TabbyAPI
# Coexists cleanly with Inkling-2-Mini-Prime via ~/.config/ingine/llm-backend.conf
# and `blackink-llm [inkling|qwen4|status]`.
#
# Usage:
#   bash scripts/install-qwen4.sh
#   SKIP_DOWNLOAD=1 bash scripts/install-qwen4.sh   # install runtime only

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TABBY_DIR="${TABBY_DIR:-$HOME/.local/share/blackink/tabbyAPI}"
MODELS_DIR="${ROOT}/models"
MODEL_REPO="${QWEN4_REPO:-Mia-AiLab/Qwen4-35B-A3B-EXL3-16GB}"
MODEL_NAME="${QWEN4_MODEL_NAME:-Qwen4-35B-A3B-EXL3-16GB}"
MODEL_DIR="${MODELS_DIR}/${MODEL_NAME}"
CONF_DIR="${HOME}/.config/ingine"
TABBY_CONFIG="${CONF_DIR}/tabby-qwen4.yml"
EXL3_VERSION="${EXL3_VERSION:-1.7.0}"
QWEN4_CTX="${QWEN4_MAX_CONTEXT:-163840}"

echo "=== [1/5] Preparing TabbyAPI directory (${TABBY_DIR}) ==="
mkdir -p "$(dirname "$TABBY_DIR")" "$MODELS_DIR" "$CONF_DIR" "$HOME/.local/bin"

if [[ ! -d "$TABBY_DIR/.git" ]]; then
  git clone --depth 1 https://github.com/theroyallab/tabbyAPI.git "$TABBY_DIR"
else
  git -C "$TABBY_DIR" pull --ff-only origin main || true
fi

echo "=== [2/5] Creating Python venv & installing PyTorch cu128 + ExLlamaV3 v${EXL3_VERSION} ==="
if [[ ! -x "$TABBY_DIR/.venv/bin/python" ]]; then
  python3 -m venv "$TABBY_DIR/.venv"
fi

VENV_PY="$TABBY_DIR/.venv/bin/python"
VENV_PIP="$TABBY_DIR/.venv/bin/pip"

"$VENV_PIP" install --upgrade pip wheel setuptools

# Install PyTorch 2.10.0 + cu128 (matches ExLlamaV3 v1.7.0 prebuilt Linux wheels for cp310-cp314)
if ! "$VENV_PY" -c "import torch; assert torch.__version__.startswith('2.10')" 2>/dev/null; then
  "$VENV_PIP" install torch==2.10.0 --index-url https://download.pytorch.org/whl/cu128
fi

PY_TAG="$("$VENV_PY" -c 'import sys; print(f"cp{sys.version_info.major}{sys.version_info.minor}")')"
EXL3_WHEEL_URL="https://github.com/turboderp-org/exllamav3/releases/download/v${EXL3_VERSION}/exllamav3-${EXL3_VERSION}+cu128.torch2.10.0-${PY_TAG}-${PY_TAG}-linux_x86_64.whl"
echo "Installing ExLlamaV3 wheel: ${EXL3_WHEEL_URL}"
"$VENV_PIP" install --upgrade "$EXL3_WHEEL_URL"
"$VENV_PY" "${ROOT}/scripts/patch-exl3-hyperconn.py"

echo "=== [3/5] Installing TabbyAPI dependencies ==="
"$VENV_PIP" install -e "$TABBY_DIR" --no-build-isolation
"$VENV_PIP" install "huggingface_hub[hf_xet]" || "$VENV_PIP" install huggingface_hub

echo "=== [4/5] Writing TabbyAPI config (${TABBY_CONFIG}) & CLI symlink ==="
cat > "$TABBY_CONFIG" <<EOF
network:
  host: 127.0.0.1
  port: 8091
  disable_auth: true
  allowed_origins: ["*"]
  api_servers: ["OAI"]
  sse_ping_interval: 15
  access_log: false
  enable_metrics: false
  web_ui: false

logging:
  log_prompt: false
  log_generation_params: false
  log_requests: false
  log_live_status: false
  log_timestamps: true
  log_auth_keys: false

model:
  model_dir: ${MODELS_DIR}
  model_name: ${MODEL_NAME}
  backend: exllamav3
  max_seq_len: ${QWEN4_CTX}
  cache_size: ${QWEN4_CTX}
  cache_mode: Q4
  ngram_ram: false
  embed_stream_from_disk: false
  chunk_size: 2048
  output_chunking: true
  max_batch_size: 1
  vision: true
  vision_offload: true
  reasoning: true
  reasoning_start_token: auto
  use_generation_config: true
  autosplit_reserve: [128]

draft_model:
  draft_mode: mtp
  draft_cache_mode: Q4
  draft_num_tokens: 3
EOF

chmod +x "${ROOT}/scripts/start-llm.sh" "${ROOT}/scripts/switch-llm.sh" "${ROOT}/scripts/llm-metrics-proxy.mjs"
ln -sf "${ROOT}/scripts/switch-llm.sh" "$HOME/.local/bin/blackink-llm"

if [[ "${SKIP_DOWNLOAD:-0}" == "1" ]]; then
  echo "=== [5/5] SKIP_DOWNLOAD=1 set; skipping Hugging Face download ==="
  exit 0
fi

echo "=== [5/5] Downloading ${MODEL_REPO} -> ${MODEL_DIR} (~56 GB, resumable) ==="
"$VENV_PY" - <<PY
from huggingface_hub import snapshot_download
snapshot_download(
    repo_id="${MODEL_REPO}",
    local_dir="${MODEL_DIR}",
    max_workers=4,
)
print("Download complete: ${MODEL_DIR}")
PY

echo ""
echo "Qwen4-35B-A3B-EXL3-16GB installed successfully!"
echo "Switch models anytime with:"
echo "  blackink-llm qwen4"
echo "  blackink-llm inkling"
echo "  blackink-llm status"
