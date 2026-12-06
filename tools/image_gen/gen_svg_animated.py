#!/usr/bin/env python3
"""Generate flat vector illustrations with Qwen-Image-2.1-Turbo and convert them to semantic SVGs via baidu/Unlimited-SVG."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from xml.etree import ElementTree

DEFAULT_IMAGE_CONFIG = Path.home() / ".config" / "ingine" / "image-gen.json"
DEFAULT_SVG_MODEL_DIR = Path(__file__).resolve().parents[2] / "models" / "image" / "unlimited-svg"
LOCK_PATH = Path("/tmp/blackink-gen-image.lock")


def load_image_config() -> dict[str, Any]:
    cfg_path = Path(os.environ.get("INGINE_IMAGE_CONFIG", str(DEFAULT_IMAGE_CONFIG)))
    if cfg_path.is_file():
        with cfg_path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            return data
    return {}


def parse_size(raw: str) -> tuple[int, int]:
    m = re.fullmatch(r"(\d{2,4})[xX](\d{2,4})", raw.strip())
    if not m:
        raise ValueError(f"Invalid size '{raw}', expected WxH such as 768x768 or 1024x768")
    w, h = int(m.group(1)), int(m.group(2))
    if w < 128 or h < 128 or w > 2048 or h > 2048 or (w % 32) != 0 or (h % 32) != 0:
        raise ValueError("Width and height must be multiples of 32 between 128 and 2048")
    return w, h


def _is_systemd_ingine_active() -> bool:
    return (
        subprocess.run(
            ["systemctl", "is-active", "--quiet", "blackink-ingine.service"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        ).returncode
        == 0
    )


def _find_ingine_serve() -> tuple[int, list[str], int] | None:
    proc_root = Path("/proc")
    if not proc_root.is_dir():
        return None
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            raw = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        if not raw:
            continue
        argv = [part.decode("utf-8", errors="replace") for part in raw.split(b"\x00") if part]
        if argv and Path(argv[0]).name == "ingine-serve":
            port = 8090
            for idx, arg in enumerate(argv[:-1]):
                if arg == "--port" and argv[idx + 1].isdigit():
                    port = int(argv[idx + 1])
                    break
            return int(entry.name), argv, port
    if _is_systemd_ingine_active():
        mp = subprocess.run(
            ["systemctl", "show", "-p", "MainPID", "--value", "blackink-ingine.service"],
            capture_output=True, text=True,
        ).stdout.strip()
        return (int(mp) if mp.isdigit() else 0), ["systemctl", "start", "blackink-ingine.service"], 8090
    return None


def _wait_ingine_idle(port: int, timeout_sec: float = 30.0) -> None:
    deadline = time.monotonic() + timeout_sec
    url = f"http://127.0.0.1:{port}/health"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as resp:
                if resp.status == 200:
                    data = json.loads(resp.read().decode("utf-8"))
                    if not data.get("running", False) and int(data.get("waiting", 0)) == 0:
                        return
        except Exception:
            return
        time.sleep(0.25)


def _stop_ingine_serve(pid: int, port: int, timeout_sec: float = 15.0) -> bool:
    _wait_ingine_idle(port)
    used_systemd = False
    if _is_systemd_ingine_active():
        res = subprocess.run(
            ["sudo", "-n", "systemctl", "stop", "blackink-ingine.service"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if res.returncode == 0:
            used_systemd = True
    if not used_systemd and pid > 0:
        os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        proc_gone = (pid <= 0) or (not Path(f"/proc/{pid}").exists())
        svc_gone = (not used_systemd) or (not _is_systemd_ingine_active())
        if proc_gone and svc_gone:
            time.sleep(1.0)
            return used_systemd
        time.sleep(0.25)
    if pid > 0 and Path(f"/proc/{pid}").exists():
        os.kill(pid, signal.SIGKILL)
    time.sleep(1.0)
    return used_systemd


def _launch_ingine_serve(argv: list[str], used_systemd: bool) -> None:
    if used_systemd:
        subprocess.run(["sudo", "-n", "systemctl", "start", "blackink-ingine.service"], check=True)
        return
    with Path("/tmp/ingine-serve.log").open("ab") as log_fh:
        subprocess.Popen(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )


def _wait_ingine_health(port: int, timeout_sec: float = 90.0) -> None:
    deadline = time.monotonic() + timeout_sec
    url = f"http://127.0.0.1:{port}/health"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.5)
    raise RuntimeError("Timed out waiting for ingine-serve to recover after GPU handoff")


def _build_illustration_prompt(raw_prompt: str) -> str:
    p = re.sub(
        r"\b(?:on\s+)?(?:a\s+)?(?:dark|black|colored|gradient|navy|green)\s+background\b",
        "",
        raw_prompt.strip(),
        flags=re.IGNORECASE,
    ).strip(" ,.")
    return (
        f"{p}, full-body head-to-toe character or brand mascot, modern flat editorial vector illustration "
        "(Duolingo / Storyset / Notion style), friendly confident front or 3/4 pose standing completely inside the frame "
        "with generous margins and a subtle soft oval ground shadow beneath the feet, clearly defined expressive eyes, "
        "bold clean silhouettes, crisp geometric shapes, cohesive palette of 3 to 4 vivid high-contrast flat colors "
        "that pop on both light and dark themes, optional 2 to 3 small floating domain symbols nearby, "
        "isolated on a pure solid white background, no cropped legs or waist-up cutoffs, "
        "no dark background, no UI screens, no phones or dashboards, no gradients, no photo textures, no text"
    )


def _is_full_canvas_rect_path(d: str, vw: float, vh: float) -> bool:
    """Detect simple rectangular backdrop paths covering most of the SVG canvas."""
    s = d.strip()
    if any(cmd in s for cmd in ("C", "c", "Q", "q", "S", "s", "A", "a")):
        return False
    nums = [float(x) for x in re.findall(r"-?\d+(?:\.\d+)?", s)]
    if len(nums) < 4:
        return False
    xs = nums[0::2]
    ys = nums[1::2]
    # Handle H/V shorthand like M104 0H920V1024H104Z
    if re.fullmatch(r"M\s*-?\d+(?:\.\d+)?[\s,]+-?\d+(?:\.\d+)?\s*H\s*-?\d+(?:\.\d+)?\s*V\s*-?\d+(?:\.\d+)?\s*H\s*-?\d+(?:\.\d+)?\s*Z?", s, re.I):
        x0, y0, x1, y1 = nums[0], nums[1], nums[2], nums[3]
        return abs(x1 - x0) >= vw * 0.72 and abs(y1 - y0) >= vh * 0.72
    if len(xs) >= 3 and len(ys) >= 3:
        return (max(xs) - min(xs)) >= vw * 0.72 and (max(ys) - min(ys)) >= vh * 0.72
    return False


def _strip_background_box(svg_text: str) -> str:
    """Remove opaque rectangular canvas backdrops so the SVG blends cleanly on light or dark themes."""
    ElementTree.register_namespace("", "http://www.w3.org/2000/svg")
    root = ElementTree.fromstring(svg_text)
    vb = [float(x) for x in re.findall(r"-?\d+(?:\.\d+)?", root.attrib.get("viewBox", "0 0 1024 1024"))]
    vw, vh = (vb[2], vb[3]) if len(vb) == 4 else (1024.0, 1024.0)

    def prune_container(parent) -> None:
        to_remove = []
        for child in list(parent):
            tag = child.tag.split("}")[-1]
            if tag == "rect":
                w = float(child.attrib.get("width", "0").replace("%", "1024") or 0)
                h = float(child.attrib.get("height", "0").replace("%", "1024") or 0)
                if w >= vw * 0.72 and h >= vh * 0.72:
                    to_remove.append(child)
            elif tag == "path":
                if _is_full_canvas_rect_path(child.attrib.get("d", ""), vw, vh):
                    to_remove.append(child)
            elif tag == "g" and child.attrib.get("id", "").lower() in ("background", "bg", "backdrop", "canvas"):
                prune_container(child)
                if len(list(child)) == 0:
                    to_remove.append(child)
        for el in to_remove:
            parent.remove(el)

    prune_container(root)
    return ElementTree.tostring(root, encoding="unicode")


def _run_image_sd_cli(cfg: dict[str, Any], prompt: str, width: int, height: int, steps: int, seed: int | None, out_path: Path) -> None:
    sd_bin = str(cfg.get("sd_cli_cuda_bin") or cfg.get("sd_cli_bin") or "sd-cli")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        sd_bin,
        "-p",
        prompt,
        "-W",
        str(width),
        "-H",
        str(height),
        "--steps",
        str(steps),
        "--cfg-scale",
        str(float(cfg.get("default_guidance", 1.0))),
        "-t",
        str(int(cfg.get("threads", 8))),
        "-o",
        str(out_path),
    ]
    if seed is not None:
        cmd.extend(["-s", str(seed)])
    for flag, key in [
        ("--diffusion-model", "diffusion_model"),
        ("-m", "model_path"),
        ("--vae", "vae_path"),
        ("--llm", "llm_path"),
        ("--sampling-method", "sampler"),
    ]:
        val = cfg.get(key)
        if val:
            cmd.extend([flag, str(val)])
    for extra in cfg.get("extra_args", []):
        cmd.append(str(extra))
    env = os.environ.copy()
    ld_extra = cfg.get("ld_library_path")
    if ld_extra:
        cur_ld = env.get("LD_LIBRARY_PATH", "")
        env["LD_LIBRARY_PATH"] = f"{ld_extra}:{cur_ld}" if cur_ld else str(ld_extra)
    proc = subprocess.run(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if proc.returncode != 0 or not out_path.is_file():
        raise RuntimeError(f"Image generation failed (exit {proc.returncode})")


def _flatten_alpha(image):
    from PIL import Image

    if image.mode not in ("RGBA", "LA", "PA") and "transparency" not in image.info:
        return image.convert("RGB")
    rgba = image.convert("RGBA")
    white = Image.new("RGB", rgba.size, (255, 255, 255))
    white.paste(rgba, mask=rgba.getchannel("A"))
    return white


def _run_unlimited_svg(model_dir: Path, input_image: Path, max_new_tokens: int) -> str:
    from PIL import Image, ImageOps
    from vllm import LLM, SamplingParams

    if not model_dir.is_dir():
        raise RuntimeError(f"Unlimited-SVG model not found at {model_dir}. Run scripts/install-svg-gen.sh first.")

    with Image.open(input_image) as image:
        padded = ImageOps.pad(
            _flatten_alpha(ImageOps.exif_transpose(image)),
            (2048, 2048),
            method=Image.Resampling.BICUBIC,
            color=(127, 127, 127),
        )

    llm = LLM(
        model=str(model_dir),
        trust_remote_code=True,
        moe_backend="triton",
        enable_prefix_caching=False,
        mm_processor_cache_gb=0,
        limit_mm_per_prompt={"image": 1},
        max_model_len=max(16384, max_new_tokens + 2048),
        max_num_seqs=1,
        gpu_memory_utilization=0.80,
        compilation_config={
            "cudagraph_mode": "FULL_DECODE_ONLY",
            "cudagraph_capture_sizes": [1, 2, 4, 8],
        },
    )
    sampling = SamplingParams(
        temperature=0.0,
        top_p=1.0,
        max_tokens=max_new_tokens,
        repetition_penalty=1.0,
    )
    outputs = llm.generate(
        [{"prompt": "<image> SVG:", "multi_modal_data": {"image": padded}}],
        sampling_params=sampling,
        use_tqdm=False,
    )
    raw = outputs[0].outputs[0].text if outputs and outputs[0].outputs else ""

    match = re.search(r"<svg\b.*?</svg>", raw or "", re.DOTALL)
    if match is None:
        raise RuntimeError("Unlimited-SVG produced an incomplete SVG output")
    svg = match.group()
    ElementTree.fromstring(svg)
    return svg


def _run_unlimited_svg_subprocess(model_dir: Path, input_image: Path, out_svg: Path, max_new_tokens: int) -> str:
    """Run Unlimited-SVG (vLLM) in an isolated child process so the OS releases 100% of CUDA VRAM on exit."""
    cmd = [
        sys.executable,
        str(Path(__file__).resolve()),
        "--_svg-worker",
        "--model-dir",
        str(model_dir),
        "--input",
        str(input_image),
        "--out",
        str(out_svg),
        "--max-tokens",
        str(max_new_tokens),
    ]
    env = os.environ.copy()
    repo_root = Path(__file__).resolve().parents[2]
    venv_dir = Path(sys.executable).parent.parent
    venv_cudnn = venv_dir / "lib" / "python3.12" / "site-packages" / "nvidia" / "cudnn" / "lib"
    cuda_home = repo_root / ".cuda-toolkit" / "nvidia" / "cu13"
    if cuda_home.is_dir():
        env.setdefault("CUDA_HOME", str(cuda_home))
        env["PATH"] = f"{cuda_home / 'bin'}:{venv_dir / 'bin'}:{env.get('PATH', '')}"
        cur_ld = env.get("LD_LIBRARY_PATH", "")
        env["LD_LIBRARY_PATH"] = f"{cuda_home / 'lib'}:{cur_ld}" if cur_ld else str(cuda_home / "lib")
    else:
        env["PATH"] = f"{venv_dir / 'bin'}:{env.get('PATH', '')}"
    if venv_cudnn.is_dir():
        cur_ld = env.get("LD_LIBRARY_PATH", "")
        env["LD_LIBRARY_PATH"] = f"{venv_cudnn}:{cur_ld}" if cur_ld else str(venv_cudnn)
    env["VLLM_USE_V2_MODEL_RUNNER"] = "0"
    env["TRITON_ALLOW_NON_CONSTEXPR_GLOBALS"] = "1"
    env["VLLM_USE_FLASHINFER_SAMPLER"] = "0"
    env["VLLM_ALLREDUCE_USE_FLASHINFER"] = "0"
    env.setdefault("CUDA_VISIBLE_DEVICES", "0")
    proc = subprocess.run(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if proc.returncode != 0 or not out_svg.is_file():
        err = (proc.stderr or proc.stdout or "").strip()[-600:]
        raise RuntimeError(f"Unlimited-SVG worker failed (exit {proc.returncode}): {err}")
    return out_svg.read_text(encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate flat vector illustration (Qwen-Image-2.1-Turbo) -> semantic SVG (Unlimited-SVG)")
    src_group = parser.add_mutually_exclusive_group(required=True)
    src_group.add_argument("--prompt", help="Illustration prompt (generates flat illustration via Qwen-Image-2.1-Turbo then converts to SVG)")
    src_group.add_argument("--input", help="Existing illustration PNG/JPG/WebP path to convert directly to SVG")
    parser.add_argument("--out", required=True, help="Output .svg file path")
    parser.add_argument("--size", default="768x768", help="Image generation size WxH (multiples of 32, default 768x768)")
    parser.add_argument("--steps", type=int, default=None, help="Inference steps (default: from image-gen.json, e.g. 8)")
    parser.add_argument("--seed", type=int, default=None, help="Optional random seed for image generation")
    parser.add_argument("--max-tokens", type=int, default=12000, help="Max SVG tokens for Unlimited-SVG (default 12000)")
    parser.add_argument("--keep-png", help="Optional path to keep the intermediate illustration PNG")
    parser.add_argument("--keep-bg", action="store_true", help="Keep opaque canvas backdrop rectangle inside SVG")
    parser.add_argument("--model-dir", default=os.environ.get("INGINE_SVG_MODEL_DIR", str(DEFAULT_SVG_MODEL_DIR)))
    parser.add_argument("--_svg-worker", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()

    out_svg = Path(args.out).expanduser().resolve()
    if out_svg.suffix.lower() != ".svg":
        raise ValueError("--out must end with .svg")
    out_svg.parent.mkdir(parents=True, exist_ok=True)
    model_dir = Path(args.model_dir).expanduser().resolve()

    if args._svg_worker:
        svg_text = _run_unlimited_svg(model_dir, Path(args.input).expanduser().resolve(), args.max_tokens)
        out_svg.write_text(svg_text, encoding="utf-8")
        return 0

    def _on_sigterm(_signum, _frame):
        raise KeyboardInterrupt("Received SIGTERM")

    signal.signal(signal.SIGTERM, _on_sigterm)

    t0 = time.monotonic()
    LOCK_PATH.parent.mkdir(parents=True, exist_ok=True)
    with LOCK_PATH.open("w") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        saved_ingine = _find_ingine_serve()
        used_systemd = False
        ingine_restarted = False
        try:
            if saved_ingine is not None:
                used_systemd = _stop_ingine_serve(saved_ingine[0], saved_ingine[2])

            with TemporaryDirectory() as tmpdir:
                if args.prompt:
                    cfg = load_image_config()
                    w, h = parse_size(args.size)
                    png_path = Path(args.keep_png).expanduser().resolve() if args.keep_png else (Path(tmpdir) / "illustration.png")
                    steps = args.steps if args.steps is not None else int(cfg.get("default_steps", 8))
                    _run_image_sd_cli(cfg, _build_illustration_prompt(args.prompt), w, h, steps, args.seed, png_path)
                    source_img = png_path
                else:
                    source_img = Path(args.input).expanduser().resolve()
                    if not source_img.is_file():
                        raise FileNotFoundError(f"Input image not found: {source_img}")

                svg_text = _run_unlimited_svg_subprocess(model_dir, source_img, out_svg, args.max_tokens)
                if not args.keep_bg:
                    svg_text = _strip_background_box(svg_text)
                    out_svg.write_text(svg_text, encoding="utf-8")
        finally:
            if saved_ingine is not None:
                _, argv, port = saved_ingine
                _launch_ingine_serve(argv, used_systemd=used_systemd)
                _wait_ingine_health(port)

    root = ElementTree.fromstring(svg_text)
    groups = [el.attrib["id"] for el in root.iter() if el.tag.split("}")[-1] == "g" and el.attrib.get("id")]
    paths = sum(1 for el in root.iter() if el.tag.split("}")[-1] == "path")
    result = {
        "ok": True,
        "svg": str(out_svg),
        "viewBox": root.attrib.get("viewBox", "0 0 1024 1024"),
        "bytes": len(svg_text.encode("utf-8")),
        "paths": paths,
        "groups": groups,
        "elapsed_sec": round(time.monotonic() - t0, 2),
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
