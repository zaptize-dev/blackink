#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VENV="$ROOT/.tools/svg-venv"
MODEL_DIR="$ROOT/models/image/unlimited-svg"
UV_BIN="${UV_BIN:-$(command -v uv || echo "$HOME/.local/bin/uv")}"

[[ -x "$UV_BIN" ]] || { echo "uv not found; install uv first" >&2; exit 1; }

echo "==> Creating isolated vLLM SVG venv at $VENV"
rm -rf "$VENV"
"$UV_BIN" venv "$VENV" --python 3.12

echo "==> Installing vLLM + PyTorch CUDA 13 + cuDNN for baidu/Unlimited-SVG"
"$UV_BIN" pip install --python "$VENV/bin/python" \
  vllm==0.33.0 torch==2.14.0 nvidia-cudnn-cu13==9.24.0.43 \
  pillow==13.0.0 huggingface_hub

echo "==> Configuring vLLM deepseek_ocr processor to 2048x2048 (no tiling)"
"$VENV/bin/python" - <<'PY'
import re
import sysconfig
from pathlib import Path

path = Path(sysconfig.get_path("purelib")) / "vllm/transformers_utils/processors/deepseek_ocr.py"
source = path.read_text(encoding="utf-8")
for name, value in {"BASE_SIZE": 2048, "IMAGE_SIZE": 2048, "CROP_MODE": False}.items():
    source, count = re.subn(rf"^{name} = .+$", f"{name} = {value}", source, flags=re.M)
    if count != 1:
        raise RuntimeError(f"Cannot configure {name} in {path}")
tmp = path.with_suffix(".py.tmp")
tmp.write_text(source, encoding="utf-8")
tmp.replace(path)
print("Configured:", path)
PY

if [[ ! -f "$MODEL_DIR/config.json" ]]; then
  echo "==> Downloading baidu/Unlimited-SVG to $MODEL_DIR"
  mkdir -p "$MODEL_DIR"
  "$VENV/bin/python" -c "from huggingface_hub import snapshot_download; snapshot_download('baidu/Unlimited-SVG', local_dir='$MODEL_DIR')"
else
  echo "==> Reusing existing baidu/Unlimited-SVG model at $MODEL_DIR"
fi

echo "==> Installing ~/.local/bin/gen_svg_animated"
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/gen_svg_animated" <<WRAP
#!/usr/bin/env bash
exec "$VENV/bin/python" "$ROOT/tools/image_gen/gen_svg_animated.py" "\$@"
WRAP
chmod +x "$HOME/.local/bin/gen_svg_animated" "$ROOT/tools/image_gen/gen_svg_animated.py"

echo "==> Done! Test with: ~/.local/bin/gen_svg_animated --prompt 'Friendly full-body pharmacist character with floating medical symbols' --out /tmp/test.svg"
