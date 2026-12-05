# Video Production Playbook (`gen-image` + `gen-video` + `view_image` + `ffmpeg`)

Follow this multi-shot film pipeline whenever creating videos, commercials, reels, or animated stories:

## 1. Storyboard First — NEVER Render a Long Story in One Clip
- `gen-video` has a hard single-clip limit of **30 seconds**, and single clips longer than **8 seconds** with dialogue will repeat speech and drift visually across MultiDiffusion windows.
- **For any video longer than 8–10 seconds** (e.g. a 30s commercial or 60s short film), ALWAYS split it into **5 to 7 second shots** (e.g. 8–10 shots for a 1-minute film).
- Each shot MUST have:
  - Its own distinct **camera framing / angle** (wide establishing, medium two-shot, close-up, tracking pan, aerial)
  - A clear **visual action** advancing the story
  - At most **1 short, unique line of dialogue** (1–2 sentences) — NEVER repeat the same dialogue across shots

## 2. Generate Consistent Character & Scene References First (`gen-image --batch`)
- Before calling `gen-video`, generate 1 clean reference image per main character (and optional key setting) in a **single** foreground `~/.local/bin/gen-image --batch -` call using the exact target art style (e.g. Studio Ghibli watercolor, 35mm cinema, Pixar 3D).
- Immediately inspect the character reference images with `view_image({ paths: [...] })` to confirm clean anatomy, consistent style, and no artifacts before rendering video.

## 3. Render Each Shot with Multi-Reference Consistency (`gen-video --ref`)
- Pass every character/element appearing in the shot via repeatable `--ref` flags, and refer to them in the prompt in exact order as `<Picture 1>`, `<Picture 2>`, `<Picture 3>`:
  ```bash
  ~/.local/bin/gen-video \
    --ref ./assets/char_bebela.png \
    --ref ./assets/char_unicorn.png \
    --size 832x480 \
    --seconds 6 \
    --audio generate \
    --out ./shots/shot01.mp4 \
    --prompt "Hand-painted Studio Ghibli anime medium shot. <Picture 1> gently pets <Picture 2> in a sunlit flower meadow as wind blows petals past the camera. <Picture 1> smiles and says in warm Brazilian Portuguese: \"Olha, meu amigo! O vento trouxe magia hoje!\" Soft piano soundtrack, birds chirping."
  ```
- `gen-video` automatically selects **`minimax-h3-ref2va-nvfp4`** when `--ref` is passed, and **`minimax-h3-fl2va-nvfp4`** when `--first-frame` / `--last-frame` (animating a pre-composed frame) or text-only is used.
- ALWAYS run `gen-video` in the **foreground** (never `nohup`/`&`) because it pauses the LLM GPU during rendering.

## 4. Visual Audit & Final Montage (`view_image` + `ffmpeg`)
- Visually inspect generated shots using `view_image({ path: "./shots/shot01.mp4" })` (extracts 4 key frames automatically). Regenerate any shot with visual glitches.
- Concatenate all approved shots cleanly into the final `.mp4` with `ffmpeg` (re-encoding audio/video consistently with `libx264` + `aac` so there are zero timestamp glitches between cuts).
