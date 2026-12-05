#!/usr/bin/env bash
set -euo pipefail

# Install sfumato tela (v0.4.7, C++20/CUDA) + MiniMax-H3-NVFP4 FL2VA video+audio weights
# and the gen-video CLI wrapper (~/.local/bin/gen-video).

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TELA_VERSION="${TELA_VERSION:-v0.4.7}"
TELA_MODELS="${TELA_MODELS:-$HOME/.tela/models}"
CLI_SRC="$ROOT/tools/image_gen/gen_video.py"
WRAPPER_LOCAL="$HOME/.local/bin/gen-video"

mkdir -p "$HOME/.local/bin" "$HOME/.local/lib" \
  "$TELA_MODELS/diffusion_models" "$TELA_MODELS/text_encoders" "$TELA_MODELS/vae" "$TELA_MODELS/loras"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "ffmpeg not found — please install it (e.g. sudo apt-get install -y ffmpeg) for MP4 muxing."
fi

if [[ ! -x "$HOME/.local/bin/tela" ]]; then
  echo "Downloading sfumato tela ${TELA_VERSION} (Linux x86_64 CUDA)..."
  curl -fsSL -C - -o /tmp/tela-linux-x86_64.tar.gz \
    "https://github.com/sfumato-ai/tela/releases/download/${TELA_VERSION}/tela-linux-x86_64.tar.gz"
  tar -xzf /tmp/tela-linux-x86_64.tar.gz -C "$HOME/.local"
  rm -f /tmp/tela-linux-x86_64.tar.gz
fi

if [[ ! -f "$HOME/.local/lib/libtela_w4a4.so" ]]; then
  echo "Downloading libtela_w4a4 (Blackwell NVFP4 kernels)..."
  curl -fsSL -C - -o "$HOME/.local/lib/libtela_w4a4.so" \
    "https://github.com/sfumato-ai/tela/releases/download/${TELA_VERSION}/libtela_w4a4-linux-x86_64.so"
  cp -f "$HOME/.local/lib/libtela_w4a4.so" "$HOME/.local/bin/libtela_w4a4.so" 2>/dev/null || true
fi

download_if_missing() {
  local url="$1"
  local dest="$2"
  if [[ ! -f "$dest" ]]; then
    echo "Downloading $(basename "$dest")..."
    curl -fsSL -C - -o "$dest" "$url"
  fi
}

download_if_missing \
  "https://huggingface.co/sfumato-ai/MiniMax-H3-NVFP4/resolve/main/dit/minimax-h3-fl2va-nvfp4.safetensors" \
  "$TELA_MODELS/diffusion_models/minimax-h3-fl2va-nvfp4.safetensors"

download_if_missing \
  "https://huggingface.co/sfumato-ai/MiniMax-H3-NVFP4/resolve/main/dit/minimax-h3-ref2va-nvfp4.safetensors" \
  "$TELA_MODELS/diffusion_models/minimax-h3-ref2va-nvfp4.safetensors"

download_if_missing \
  "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors" \
  "$TELA_MODELS/text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors"

download_if_missing \
  "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_video_vae_int8_convrot.safetensors" \
  "$TELA_MODELS/vae/minimax_h3_video_vae_int8_convrot.safetensors"

download_if_missing \
  "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_audio_vae_fp32.safetensors" \
  "$TELA_MODELS/vae/minimax_h3_audio_vae_fp32.safetensors"

cat > "$WRAPPER_LOCAL" <<EOF
#!/usr/bin/env bash
exec python3 "$CLI_SRC" "\$@"
EOF
chmod +x "$WRAPPER_LOCAL"

if [[ -w /usr/local/bin ]]; then
  ln -sf "$WRAPPER_LOCAL" /usr/local/bin/gen-video
  echo "Installed gen-video -> /usr/local/bin/gen-video"
elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  sudo ln -sf "$WRAPPER_LOCAL" /usr/local/bin/gen-video
  echo "Installed gen-video -> /usr/local/bin/gen-video"
else
  echo "Installed gen-video -> $WRAPPER_LOCAL"
fi

LD_LIBRARY_PATH="$HOME/.local/lib:${LD_LIBRARY_PATH:-}" "$HOME/.local/bin/tela" doctor || true
