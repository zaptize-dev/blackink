<div align="center">

# BlackInk

**A complete local AI coding studio & ultra-fast C++/CUDA inference engine built for a single 16 GB NVIDIA Blackwell GPU.**

*104K context · Full-NVFP4 + FP8 · DSpark Speculative Decoding · CPU Vision · Local Image Gen · Web IDE & Coding Agent*

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![CUDA 13.4](https://img.shields.io/badge/CUDA-13.4_Blackwell_sm__120a-76B900.svg)](#requirements)
[![Model: Inkling-2-Mini-Prime](https://img.shields.io/badge/Model-Inkling--2--Mini--Prime-8B5CF6.svg)](https://huggingface.co/nokeepai/Inkling-2-Mini-Prime)
[![OpenAI Compatible](https://img.shields.io/badge/API-OpenAI_Compatible-10B981.svg)](#openai-compatible-api)

</div>

---

## Why BlackInk?

Running a frontier-class local coding agent on a **16 GB GPU (RTX 5060 Ti 16 GB)** usually forces painful compromises: tiny context windows, slow Python runtimes, no vision, no image generation, and models that get stuck overthinking instead of shipping code.

**BlackInk** eliminates those compromises in one self-contained stack:

* **Pure C++20 / CUDA Engine (`ingine-serve`)** — Zero Python or PyTorch at runtime. Transcodes layers 20–23 from `MXFP8` to native `NVFP4` on startup (`--full-nvfp4`), quantizes dense projections to `FP8`, and packs **106,496 (104K) tokens of Q4 KV cache** plus **DSpark speculative decoding** into **15.8 GiB of VRAM**.
* **Powered by [`nokeepai/Inkling-2-Mini-Prime`](https://huggingface.co/nokeepai/Inkling-2-Mini-Prime) (v1.1)** — 26.4B MoE (3.4B active) looped transformer trained to stop overthinking, cut loops, and write working code instead of stalling in multi-turn debugging.
* **Built-in Vision on CPU/RAM (0 Bytes of VRAM)** — Attach screenshots or images directly in chat (`Ctrl+V`, drag & drop, or file picker). The 23-layer ViT encoder runs lazily on CPU (`~1.1 GiB RAM`, AVX2/FMA) so your GPU keeps 100% of its VRAM for reasoning and context.
* **BlackInk Studio (Web IDE + Coding Agent)** — A fast, zero-dependency Node.js web workspace (`:3080`) featuring streaming reasoning, tool execution, a VS Code-style syntax-highlighted file editor, file uploads, live app preview, and a real interactive OS bash terminal.
* **Local Image & Animated SVG Generation with Automatic GPU Handoff** — Built-in `gen-image` CLI (**Qwen-Image-2.1-Turbo** GGUF via `stable-diffusion.cpp`) and `gen_svg_animated` (`Qwen-Image-2.1-Turbo` → `baidu/Unlimited-SVG` via `vLLM`) with automatic `systemd` GPU handoff: pauses `ingine-serve`, generates assets on CUDA in seconds, and seamlessly brings the LLM back online.
* **Built-in Design Taste Skill (`TASTE`)** — Ships with an opinionated, site-agnostic frontend design system prompt distilled from community design-engineering standards (`skills/frontend-design.md`) so generated apps look intentional rather than generic AI templates.

---

## Benchmarks on a Single RTX 5060 Ti 16 GB

Measured on **NVIDIA GeForce RTX 5060 Ti 16 GB (`sm_120a`)** with `--max-ctx 106496 --dense-fp8 --full-nvfp4 --kv-q4 --spec`:

| Metric | Result |
|---|---|
| **VRAM Footprint** | `15,796 MiB / 16,311 MiB` (104K Q4 KV + DSpark MTP active) |
| **Coding & Structured Generation** | **182 – 213 tok/s** |
| **Conversational / Reasoning (PT-BR / EN)** | **120 – 183 tok/s** |
| **Prompt Prefill (`prefill_chunk = 256`, FP4 MoE)** | **>3,180 tok/s** |
| **Local Image Gen (`Qwen-Image-2.1-Turbo`, `1024×1024`, 8 steps)** | **~15.5 s** on CUDA (with automatic `systemd` GPU handoff) |
| **Vision Encoder VRAM Overhead** | **0 MiB** (runs on CPU/RAM) |

---

## Architecture at a Glance

```text
Browser (LAN / Localhost)
  ├── BlackInk Studio (:3080)  ──▶  Chat (Streaming + Images) · Code Editor · Preview · OS Terminal
  │     └── skills/frontend-design.md (TASTE) + config.json (dynamic model detection)
  │
  └── ingine-serve (:8090)     ──▶  OpenAI-Compatible API (/v1/chat/completions, /v1/models, /health)
        ├── GPU (16 GB Blackwell)   NVFP4 Experts · FP8 Dense · 104K Q4 KV Cache · DSpark Speculator
        ├── CPU / RAM (~1.1 GiB)    Lazy 23-Layer Vision Encoder (image_url multimodal support)
        ├── gen-image (on-demand)   Systemd GPU Handoff ──▶ Qwen-Image-2.1-Turbo CUDA ──▶ Auto-Resume LLM
        └── gen_svg_animated        Systemd GPU Handoff ──▶ Qwen-Image-2.1-Turbo + Unlimited-SVG (vLLM) ──▶ Auto-Resume LLM
```

---

## Quick Start

### Requirements

* **OS:** Linux `x86_64`
* **GPU:** NVIDIA Blackwell (`sm_120a`, compute capability `12.0`) with **≥ 16 GB VRAM** (RTX 5060 Ti 16 GB, RTX 5070 Ti, RTX 5080, RTX 5090)
* **Driver:** NVIDIA Driver `580+` (CUDA 13 capable)
* **Compiler:** GCC 12–16 (C++20)
* **Disk:** ~24 GB free space (20.2 GB pinned model weights + private CUDA 13.4 toolkit)
* **Optional:** Node.js 20+ for **BlackInk Studio**

### One-Line Install

```bash
curl -fsSL https://raw.githubusercontent.com/zaptize-dev/blackink/main/get.sh | bash
```

Or clone and run the interactive installer manually:

```bash
git clone https://github.com/zaptize-dev/blackink.git
cd blackink
bash setup.sh
```

Option **1** in `setup.sh` validates your GPU/driver, installs a private isolated CUDA 13.4 toolkit + CMake/Ninja, compiles `ingine-serve`, and downloads & SHA-256-verifies the pinned `nokeepai/Inkling-2-Mini-Prime` weights defined in [`runtime-manifest.json`](runtime-manifest.json).

### Full Reproducible Stack (Image Gen, Animated SVG & Systemd Services)

To replicate the complete production setup on a clean machine:

```bash
# 1. Install local image generation (Qwen-Image-2.1-Turbo GGUF + stable-diffusion.cpp CUDA)
bash scripts/install_image_gen.sh

# 2. Install animated character SVG pipeline (baidu/Unlimited-SVG on vLLM)
bash scripts/install-svg-gen.sh

# 3. Install local HD video + audio generation (MiniMax-H3-NVFP4 via sfumato tela)
bash scripts/install-video-gen.sh

# 4. Install one-command GitHub + Coolify deploy CLI (blackink-deploy)
bash scripts/install-deploy.sh

# 5. Install systemd services (blackink-ingine + blackink-studio) & GPU handoff sudoers rule
bash scripts/install-services.sh
```

---

## Daily CLI Commands

Once installed (`~/.local/bin/ingine` or `scripts/ingine`):

```bash
ingine start      # start ingine-serve in the background
ingine stop       # stop the server and release VRAM
ingine status     # service state, health, active model, and GPU memory
ingine links      # print active URLs (API, Chat, Monitor, Studio)
ingine logs -f    # stream live server logs and tok/s telemetry
ingine serve      # run in foreground (pass extra flags directly to ingine-serve)
ingine update     # pull latest commits and rebuild incrementally
```

### Launching BlackInk Studio

```bash
STUDIO_HOST=0.0.0.0 STUDIO_PORT=3080 INGINE_URL=http://127.0.0.1:8090 \
  node scripts/blackink-studio/server.mjs
```

Then open **`http://<server-ip>:3080`** in your browser.

---

## BlackInk Studio Highlights

* **Multimodal Chat:** Paste screenshots (`Ctrl+V`), drag & drop, or click **Imagem** to send up to 6 images per prompt directly to the native vision encoder.
* **Centralized Model Config:** Active model ID is auto-detected live from `ingine-serve` (`/health`) with fallback to [`scripts/blackink-studio/config.json`](scripts/blackink-studio/config.json) — swap models once in `runtime-manifest.json` and the entire UI follows automatically.
* **Built-in IDE:** VS Code-style syntax highlighting, project folder isolation, multi-file upload into project directories, live port-scanner preview iframe, and a full WebSocket PTY bash terminal.
* **Smart Agent Controls:** Adaptive `reasoning_effort` (`Flash` / `Padrão` / `Deep`), automatic context compaction, loop guardrails, and full command tooltips on hover.

---

## OpenAI-Compatible API

Point any OpenAI-compatible client (Cursor, OpenHands, Continue, Python SDK, `curl`) to `http://<server-ip>:8090/v1`:

```bash
curl -s http://127.0.0.1:8090/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "inkling-2-mini-prime",
    "messages": [{"role": "user", "content": "Write a clean Go HTTP healthcheck handler."}],
    "reasoning_effort": "low",
    "max_tokens": 2048
  }'
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8090/v1", api_key="none")
stream = client.chat.completions.create(
    model="inkling-2-mini-prime",
    messages=[{"role": "user", "content": "Explain NVFP4 block-scaled quantization concisely."}],
    reasoning_effort="medium",
    stream=True,
)
for chunk in stream:
    delta = chunk.choices[0].delta
    print(getattr(delta, "reasoning_content", None) or delta.content or "", end="", flush=True)
```

---

## Project Structure

| Path | Description |
|---|---|
| [`runtime-manifest.json`](runtime-manifest.json) | Single source of truth for pinned model weights, SHA-256 hashes, serving flags, and CUDA toolchain |
| [`native/`](native/) | C++20 / CUDA Blackwell (`sm_120a`) inference engine (`ingine-serve`), FP4 MoE kernels, Q4 KV cache, CPU vision encoder |
| [`scripts/blackink-studio/`](scripts/blackink-studio/) | BlackInk Studio Web IDE, multimodal agent server, `config.json`, and `skills/frontend-design.md` |
| [`tools/image_gen/`](tools/image_gen/) | Local `gen-image` (`Qwen-Image-2.1-Turbo`) & `gen_svg_animated` (`Unlimited-SVG`) CLIs with automatic `systemd` GPU handoff |
| [`scripts/ingine`](scripts/ingine), [`scripts/install.sh`](scripts/install.sh), [`scripts/install_image_gen.sh`](scripts/install_image_gen.sh), [`scripts/install-svg-gen.sh`](scripts/install-svg-gen.sh), [`scripts/install-services.sh`](scripts/install-services.sh) | Fully reproducible installer, media pipelines, and `systemd` service setup |

---

## License & Credits

Licensed under **Apache-2.0** (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).

* Base architecture & weights: [Thinking Machines Lab — Inkling-2-Mini](https://huggingface.co/thinkingmachines/Inkling-2-Mini) (Apache-2.0)
* Default tuned checkpoint: [nokeepai/Inkling-2-Mini-Prime](https://huggingface.co/nokeepai/Inkling-2-Mini-Prime) (Apache-2.0)
* Default image model: [Qwen-Image-2.1-Turbo](https://huggingface.co/Qwen/Qwen-Image-2.1) (`qwen-research` license) via GGUF (`abenzerps/Qwen-Image-2.1-Turbo-Quantized`)
* Semantic SVG vectorizer: [baidu/Unlimited-SVG](https://huggingface.co/baidu/Unlimited-SVG)
* Upstream engine foundation: `ingine`
* CUDA runtime components retain NVIDIA's license terms.

This is an independent community project and is not endorsed by Thinking Machines Lab or NVIDIA.
