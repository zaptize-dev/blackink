#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VENV="$ROOT/.tools/svg-venv"
MODEL_DIR="$ROOT/models/image/unlimited-svg"
UV_BIN="${UV_BIN:-$(command -v uv || echo "$HOME/.local/bin/uv")}"

[[ -x "$UV_BIN" ]] || { echo "uv not found; install uv first" >&2; exit 1; }

echo "==> Creating isolated SVG venv at $VENV"
"$UV_BIN" venv "$VENV" --python 3.12

echo "==> Installing PyTorch CUDA + Transformers 4.46.3 for baidu/Unlimited-SVG"
"$UV_BIN" pip install --python "$VENV/bin/python" \
  torch torchvision transformers==4.46.3 tokenizers==0.20.3 \
  safetensors pillow einops addict easydict accelerate requests huggingface_hub

echo "==> Downloading baidu/Unlimited-SVG to $MODEL_DIR"
mkdir -p "$MODEL_DIR"
"$VENV/bin/python" -c "from huggingface_hub import snapshot_download; snapshot_download('baidu/Unlimited-SVG', local_dir='$MODEL_DIR')"

echo "==> Installing ~/.local/bin/gen_svg_animated"
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/gen_svg_animated" <<WRAP
#!/usr/bin/env bash
exec "$VENV/bin/python" "$ROOT/tools/image_gen/gen_svg_animated.py" "\$@"
WRAP
chmod +x "$HOME/.local/bin/gen_svg_animated" "$ROOT/tools/image_gen/gen_svg_animated.py"

echo "==> Done! Test with: ~/.local/bin/gen_svg_animated --prompt 'friendly doctor with floating medical icons' --out /tmp/test.svg"
