#!/usr/bin/env python3
"""Generate HD videos with native stereo audio using MiniMax-H3-NVFP4 via sfumato tela.

Handles automatic systemd GPU handoff with ingine-serve (shared lock with gen-image
and gen_svg_animated) so the full 16 GB Blackwell VRAM is available during rendering.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

LOCK_PATH = Path("/tmp/blackink-gen-image.lock")
DEFAULT_TELA_BIN = Path.home() / ".local" / "bin" / "tela"
DEFAULT_TELA_LIB = Path.home() / ".local" / "lib"
DEFAULT_FL2VA_CHECKPOINT = "minimax-h3-fl2va-nvfp4.safetensors"
DEFAULT_REF2VA_CHECKPOINT = "minimax-h3-ref2va-nvfp4.safetensors"
MAX_SINGLE_CLIP_SECONDS = 30.0
MAX_SINGLE_CLIP_FRAMES = 721  # 30s at 24fps (4k+1)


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
    health_url = f"http://127.0.0.1:{port}/health"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(health_url, timeout=1.5) as resp:
                if resp.status == 200:
                    data = json.loads(resp.read().decode("utf-8"))
                    if not data.get("running", False) and int(data.get("waiting", 0)) == 0:
                        return
        except Exception:
            return
        time.sleep(0.25)


def _is_systemd_ingine_active() -> bool:
    return subprocess.run(
        ["systemctl", "is-active", "--quiet", "blackink-ingine.service"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ).returncode == 0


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
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        proc_gone = (pid <= 0) or (not Path(f"/proc/{pid}").exists())
        svc_gone = (not used_systemd) or (not _is_systemd_ingine_active())
        if proc_gone and svc_gone:
            time.sleep(1.0)
            return used_systemd
        time.sleep(0.25)
    if pid > 0:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    time.sleep(1.0)
    return used_systemd


def _launch_ingine_serve(argv: list[str], used_systemd: bool = False) -> None:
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
    health_url = f"http://127.0.0.1:{port}/health"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(health_url, timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.5)
    raise RuntimeError("Timed out waiting for ingine-serve to recover after GPU handoff")


def _seconds_to_frames(seconds: float) -> int:
    # MiniMax-H3 uses 24fps with 4k+1 frame counts (e.g., 3s=73, 5s=121, 10s=241, max 30s=721)
    clamped = max(1.0, min(MAX_SINGLE_CLIP_SECONDS, float(seconds)))
    raw = max(25, min(MAX_SINGLE_CLIP_FRAMES, int(round(clamped * 24)) + 1))
    return ((raw - 1) // 4) * 4 + 1


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="gen-video",
        description="Generate HD video with native audio using MiniMax-H3-NVFP4 via tela (with automatic GPU handoff).",
    )
    parser.add_argument("--prompt", required=True, help="Detailed English cinematic prompt (visuals + motion + sound)")
    parser.add_argument("--out", required=True, help="Output .mp4 file path")
    parser.add_argument("--size", default="1280x736", help="Video resolution WxH (e.g. 1280x736, 736x1280, 832x480; default 1280x736)")
    parser.add_argument("--seconds", type=float, default=None, help="Target clip duration in seconds (2..30, default 5s; for longer films stitch 5-7s shots with ffmpeg)")
    parser.add_argument("--frames", type=int, default=121, help="Exact frame count (default 121 ~= 5s at 24fps; max 721 ~= 30s)")
    parser.add_argument("--first-frame", help="Optional starting image path for Image-to-Video (auto-uses FL2VA)")
    parser.add_argument("--last-frame", help="Optional ending keyframe image path (auto-uses FL2VA)")
    parser.add_argument("--ref", action="append", default=[], help="Optional character/scene reference image path (repeatable; auto-uses Ref2VA as <Picture 1>, <Picture 2>, ...)")
    parser.add_argument("--audio", choices=["generate", "forced", "none"], default="generate", help="Audio mode (default: generate)")
    parser.add_argument("--seed", type=int, default=-1, help="Random seed (-1 for random)")
    parser.add_argument("--crf", type=int, default=18, help="H.264 quality CRF (default 18)")
    parser.add_argument("--checkpoint", default=None, help="Optional DiT checkpoint override (auto-selects Ref2VA when --ref is used, else FL2VA)")
    parser.add_argument("--quiet", action="store_true", help="Suppress JSON output")
    args = parser.parse_args()

    out_path = Path(args.out).expanduser().resolve()
    if out_path.suffix.lower() != ".mp4":
        raise ValueError("--out must end with .mp4")
    out_path.parent.mkdir(parents=True, exist_ok=True)

    tela_bin = Path(os.environ.get("TELA_BIN", str(DEFAULT_TELA_BIN)))
    if not tela_bin.is_file():
        raise FileNotFoundError(f"tela binary not found at {tela_bin}. Run 'bash scripts/install-video-gen.sh' first.")

    if args.seconds is not None and args.seconds > MAX_SINGLE_CLIP_SECONDS:
        raise ValueError(
            f"Single clip max duration is {int(MAX_SINGLE_CLIP_SECONDS)}s (got {args.seconds}s). "
            "For longer videos, generate multiple 5-7s scenes and concatenate with ffmpeg."
        )
    frames = _seconds_to_frames(args.seconds) if args.seconds is not None else min(MAX_SINGLE_CLIP_FRAMES, max(25, int(args.frames)))

    models_dir = Path(os.environ.get("TELA_MODELS", str(Path.home() / ".tela" / "models"))) / "diffusion_models"
    if args.checkpoint:
        checkpoint = args.checkpoint
    elif args.ref and (models_dir / DEFAULT_REF2VA_CHECKPOINT).is_file():
        checkpoint = DEFAULT_REF2VA_CHECKPOINT
    else:
        checkpoint = os.environ.get("TELA_VIDEO_CHECKPOINT", DEFAULT_FL2VA_CHECKPOINT)

    cmd = [
        str(tela_bin),
        "render",
        "--checkpoint",
        checkpoint,
        "--quant",
        "vae-video-dec=int8",
        "--lora",
        "none",
        "--size",
        args.size,
        "--frames",
        str(frames),
        "--audio",
        args.audio,
        "--seed",
        str(args.seed),
        "--crf",
        str(args.crf),
        "--preview",
        "off",
        "--prompt",
        args.prompt,
        "-o",
        str(out_path),
    ]
    if frames > 145:
        # Flat-VRAM MultiDiffusion windowing for long videos (up to 60s on 16 GB VRAM)
        cmd.extend(["--window-frames", "121", "--window-overlap", "25"])
    if args.first_frame:
        ff = Path(args.first_frame).expanduser().resolve()
        if not ff.is_file():
            raise FileNotFoundError(f"First-frame image not found: {ff}")
        cmd.extend(["--first-frame", str(ff)])
    if args.last_frame:
        lf = Path(args.last_frame).expanduser().resolve()
        if not lf.is_file():
            raise FileNotFoundError(f"Last-frame image not found: {lf}")
        cmd.extend(["--last-frame", str(lf)])
    for r in args.ref or []:
        rp = Path(r).expanduser().resolve()
        if not rp.is_file():
            raise FileNotFoundError(f"Reference image not found: {rp}")
        cmd.extend(["--ref", str(rp)])

    env = os.environ.copy()
    env["TELA_OVERWRITE"] = "1"
    cur_ld = env.get("LD_LIBRARY_PATH", "")
    lib_dir = str(DEFAULT_TELA_LIB)
    env["LD_LIBRARY_PATH"] = f"{lib_dir}:{cur_ld}" if cur_ld else lib_dir

    def _on_sigterm(_signum, _frame):
        raise KeyboardInterrupt("Received SIGTERM")

    signal.signal(signal.SIGTERM, _on_sigterm)

    t0 = time.monotonic()
    LOCK_PATH.parent.mkdir(parents=True, exist_ok=True)
    with LOCK_PATH.open("w") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        saved_ingine = _find_ingine_serve()
        used_systemd = False
        try:
            if saved_ingine is not None:
                used_systemd = _stop_ingine_serve(saved_ingine[0], saved_ingine[2])

            proc = subprocess.run(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            if proc.returncode != 0 or not out_path.is_file():
                err_tail = (proc.stderr or proc.stdout or "").strip()[-600:]
                raise RuntimeError(f"tela render failed (exit {proc.returncode}): {err_tail}")
        finally:
            if saved_ingine is not None:
                _, argv, port = saved_ingine
                _launch_ingine_serve(argv, used_systemd=used_systemd)
                _wait_ingine_health(port)

    elapsed = round(time.monotonic() - t0, 2)
    result = {
        "ok": True,
        "path": str(out_path),
        "checkpoint": checkpoint,
        "size": args.size,
        "frames": frames,
        "audio": args.audio,
        "bytes": out_path.stat().st_size,
        "elapsed_sec": elapsed,
    }
    if not args.quiet:
        print(json.dumps(result))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        raise SystemExit(1)
