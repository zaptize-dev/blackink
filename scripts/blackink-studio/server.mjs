#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { createTelegramBridge } from './telegram.mjs';
import { createTaskScheduler } from './scheduler.mjs';

function detectLanIp() {
  if (process.env.STUDIO_PUBLIC_HOST) return process.env.STUDIO_PUBLIC_HOST;
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}
const LAN_IP = detectLanIp();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const SKILLS_DIR = path.join(__dirname, 'skills');

function loadSkill(name) {
  try {
    return fs.readFileSync(path.join(SKILLS_DIR, `${name}.md`), 'utf8');
  } catch {
    return '';
  }
}

function needsFrontendSkill(promptText, session) {
  const s = `${promptText || ''} ${session?.title || ''} ${session?.project || ''}`.toLowerCase();
  return /\b(site|website|landing|page|página|pagina|html|css|ui|ux|design|layout|portal|dashboard|frontend|web|app|loja|portf[oó]lio)\b/i.test(s);
}

function needsDeploySkill(promptText) {
  const s = String(promptText || '').toLowerCase();
  return /\b(deploy|coolify|publicar|subir|produ[cç][aã]o|github|reposit[oó]rio|redeploy|atualizar.*(site|app|produ[cç][aã]o|coolify)|git\s+push)\b/i.test(s);
}

function needsVideoSkill(promptText) {
  const s = String(promptText || '').toLowerCase();
  return /\b(v[ií]deo|video|curta|filme|comercial|reel|reels|trailer|clipe|gen-video|anima(r|ção).*(imagem|foto|cena))\b/i.test(s);
}

function loadStudioConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}

const STUDIO_CONFIG = loadStudioConfig();
const HOST = process.env.STUDIO_HOST || '0.0.0.0';
const PORT = Number(process.env.STUDIO_PORT || 3080);
const WORKSPACE_ROOT = path.resolve(process.env.STUDIO_WORKSPACE || process.env.DSH_WORKSPACE || path.join(process.env.HOME || '/tmp', 'workspace'));
const INGINE_URL = (process.env.INGINE_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
const CONFIG_MODEL = process.env.STUDIO_MODEL || STUDIO_CONFIG.model || 'inkling-2-mini-prime';
let detectedModelName = '';
let detectedModelContext = 0;
function getActiveModel() {
  return detectedModelName || process.env.STUDIO_MODEL || CONFIG_MODEL;
}
const MODEL_CONTEXT = Number(process.env.STUDIO_CONTEXT || STUDIO_CONFIG.context || 106496);
function getActiveContext() {
  return detectedModelContext || MODEL_CONTEXT;
}
const DEFAULT_EFFORT = String(process.env.STUDIO_EFFORT || STUDIO_CONFIG.reasoning_effort || 'medium');
const SESSIONS_DIR = path.join(WORKSPACE_ROOT, '.blackink-sessions');

await fsp.mkdir(WORKSPACE_ROOT, { recursive: true });
await fsp.mkdir(SESSIONS_DIR, { recursive: true });

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

const TOOLS_SPEC = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files and directories at a relative path inside the active project.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path (default ".")' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file with line numbers.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path' },
          start_line: { type: 'integer', description: '1-based start line (optional)' },
          end_line: { type: 'integer', description: '1-based end line (optional)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file with full contents.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path' },
          content: { type: 'string', description: 'Full file content' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact target substring in an existing file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path' },
          target: { type: 'string', description: 'Exact text to replace' },
          replacement: { type: 'string', description: 'Replacement text' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command in the active project directory. For background servers, use nohup ... >/tmp/srv.log 2>&1 &',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
          timeout_ms: { type: 'integer', description: 'Timeout in ms (default 30000)' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Fast text/regex search across project files (skips node_modules/.git).',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Search text or regex pattern' },
          path: { type: 'string', description: 'Relative directory or file (default ".")' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'view_image',
      description: 'Visually inspect 1 to 4 local image files (.png, .jpg, .jpeg, .webp, .gif) OR a local .mp4 video (auto-extracts 4 key frames via ffmpeg) inside the active project using your native pixel vision encoder.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Single relative image or .mp4 video path (e.g. "comic/p01.png" or "shots/shot01.mp4")' },
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of up to 4 relative image paths to inspect together',
          },
        },
      },
    },
  },
];

function safeResolve(baseDir, relPath = '.') {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, relPath || '.');
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error(`Path escapes workspace: ${relPath}`);
  }
  return target;
}

function getProjectDir(project = '') {
  if (!project || project === '.') return WORKSPACE_ROOT;
  return safeResolve(WORKSPACE_ROOT, project);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw new Error('Payload too large');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendSse(res, event, data) {
  if (!res || res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch { }
}

async function listTree(dir, baseDir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const filtered = entries
    .filter((e) => !e.name.startsWith('.') && !['node_modules', '__pycache__', 'dist', 'build', 'target'].includes(e.name))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  return filtered.slice(0, 200).map((e) => ({
    name: e.name,
    path: path.relative(baseDir, path.join(dir, e.name)),
    type: e.isDirectory() ? 'dir' : 'file',
    children: null,
  }));
}

function runShell(command, cwd, timeoutMs = 30000, signal = undefined) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ exitCode: -1, timedOut: false, aborted: true, stdout: '', stderr: '[Interrompido pelo usuário]' });
      return;
    }
    const home = process.env.HOME || '/home/zaptize';
    const child = spawn('bash', ['-lc', command], {
      cwd,
      detached: true,
      env: {
        ...process.env,
        TERM: 'dumb',
        PUPPETEER_CACHE_DIR: process.env.PUPPETEER_CACHE_DIR || path.join(home, '.cache', 'puppeteer'),
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(home, '.cache', 'ms-playwright'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const cap = 24000;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ exitCode: code ?? -1, timedOut, aborted, stdout, stderr });
    };
    const onAbort = () => {
      aborted = true;
      stderr += '\n[Interrompido pelo usuário]';
      try { process.kill(-child.pid, 'SIGTERM'); } catch { }
      setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { }
      }, 2500);
      finish(-1);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => {
      if (stdout.length < cap) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < cap) stderr += d.toString('utf8');
    });
    const isBatchImg = /\bgen-image\b[\s\S]*--batch\b/.test(command);
    const isVideoGen = /\b(gen-video|tela\s+render)\b/.test(command);
    const isLongCmd = /\b(gen_svg_animated|gen-image|gen-video|blackink-deploy)\b/.test(command);
    const maxCap = isVideoGen ? 2700000 : (isBatchImg ? 1800000 : (isLongCmd ? 360000 : 300000));
    const defaultMs = isVideoGen ? 2700000 : (isBatchImg ? 1800000 : (isLongCmd ? 360000 : 30000));
    const effectiveTimeout = Math.min(
      Math.max(timeoutMs || defaultMs, isLongCmd ? defaultMs : 1000),
      maxCap,
    );
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGTERM'); } catch { }
      finish(-1);
    }, effectiveTimeout);
    child.on('exit', (code) => {
      setTimeout(() => finish(code), 60);
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(-1);
    });
  });
}

async function executeTool(name, args, projectDir, signal = undefined) {
  try {
    if (name === 'list_dir') {
      const target = safeResolve(projectDir, args?.path || '.');
      const entries = await fsp.readdir(target, { withFileTypes: true });
      const lines = entries
        .filter((e) => !['node_modules', '.git', '.blackink-sessions'].includes(e.name))
        .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
        .slice(0, 150)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      return lines.join('\n') || '(empty directory)';
    }
    if (name === 'read_file') {
      const target = safeResolve(projectDir, args.path);
      const raw = await fsp.readFile(target, 'utf8');
      const lines = raw.split('\n');
      const start = Math.max(1, Number(args.start_line || 1));
      const end = Math.min(lines.length, Number(args.end_line || start + 299));
      const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
      const note = end < lines.length ? `\n... (${lines.length - end} more lines)` : '';
      return slice + note;
    }
    if (name === 'write_file') {
      const target = safeResolve(projectDir, args.path);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, args.content ?? '', 'utf8');
      return `Wrote ${args.path} (${(args.content ?? '').length} bytes)`;
    }
    if (name === 'edit_file') {
      const target = safeResolve(projectDir, args.path);
      const raw = await fsp.readFile(target, 'utf8');
      if (!raw.includes(args.target)) {
        return `Error: target substring not found in ${args.path}. Use read_file to inspect exact lines.`;
      }
      const updated = raw.replace(args.target, args.replacement ?? '');
      await fsp.writeFile(target, updated, 'utf8');
      return `Updated ${args.path}`;
    }
    if (name === 'run_command') {
      const r = await runShell(args.command, projectDir, args.timeout_ms, signal);
      const parts = [];
      if (r.stdout) parts.push(r.stdout.trimEnd());
      if (r.stderr) parts.push(`[stderr]\n${r.stderr.trimEnd()}`);
      if (r.timedOut) parts.push('[timed out]');
      parts.push(`[exit ${r.exitCode}]`);
      return parts.join('\n');
    }
    if (name === 'search_files') {
      const target = safeResolve(projectDir, args?.path || '.');
      const pat = String(args.pattern || '').replace(/'/g, "'\\''");
      const cmd = `if command -v rg >/dev/null 2>&1; then rg -n --max-count=60 --max-columns=220 --max-columns-preview -g '!node_modules' -g '!.git' -g '!.blackink-sessions' -g '!*.min.js' -g '!*.min.css' -g '!*.map' '${pat}' '${target}'; else grep -rnE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.blackink-sessions --exclude='*.min.js' --exclude='*.min.css' --exclude='*.map' '${pat}' '${target}' | head -n 60 | cut -c1-220; fi`;
      const r = await runShell(cmd, projectDir, 10000);
      return (r.stdout.trim() || '(no matches)').slice(0, 6000);
    }
    if (name === 'view_image') {
      const reqPaths = [];
      if (Array.isArray(args?.paths)) {
        for (const p of args.paths) if (typeof p === 'string' && p.trim()) reqPaths.push(p.trim());
      }
      if (typeof args?.path === 'string' && args.path.trim()) {
        reqPaths.push(args.path.trim());
      }
      const uniquePaths = [...new Set(reqPaths)].slice(0, 4);
      if (!uniquePaths.length) return 'Tool error (view_image): provide "path" or "paths".';
      const imgMime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
      const loaded = [];
      const errors = [];
      for (const rel of uniquePaths) {
        try {
          const target = safeResolve(projectDir, rel);
          const stat = await fsp.stat(target);
          if (!stat.isFile()) { errors.push(`${rel}: not a file`); continue; }
          const ext = path.extname(target).toLowerCase();
          if (ext === '.mp4') {
            const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'blackink-vframe-'));
            try {
              const durRes = await runShell(`ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "${target}"`, projectDir, 10000);
              const dur = Math.max(1, parseFloat((durRes.stdout || '').trim()) || 5);
              const stamps = [0.1, 0.35, 0.65, 0.9].map((f) => Math.max(0, Math.min(dur - 0.1, dur * f)));
              for (let k = 0; k < stamps.length && loaded.length < 4; k++) {
                const frameOut = path.join(tmpDir, `f${k + 1}.jpg`);
                await runShell(`ffmpeg -y -v error -ss ${stamps[k].toFixed(2)} -i "${target}" -frames:v 1 -q:v 4 "${frameOut}"`, projectDir, 15000);
                if (fs.existsSync(frameOut)) {
                  const buf = await fsp.readFile(frameOut);
                  loaded.push({ path: `${rel}@${stamps[k].toFixed(1)}s`, dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`, bytes: buf.length });
                }
              }
            } finally {
              await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
            }
            continue;
          }
          const mime = imgMime[ext];
          if (!mime) { errors.push(`${rel}: unsupported image format (${ext})`); continue; }
          if (stat.size > 12 * 1024 * 1024) { errors.push(`${rel}: image too large (>12 MB)`); continue; }
          const b64 = (await fsp.readFile(target)).toString('base64');
          loaded.push({ path: rel, dataUrl: `data:${mime};base64,${b64}`, bytes: stat.size });
        } catch (e) {
          errors.push(`${rel}: ${e.message}`);
        }
      }
      if (!loaded.length) return `Tool error (view_image): ${errors.join('; ')}`;
      const summary = `Loaded ${loaded.length} image(s) into vision: ${loaded.map((x) => `${x.path} (${Math.round(x.bytes / 1024)} KB)`).join(', ')}` + (errors.length ? ` | Errors: ${errors.join('; ')}` : '');
      return { text: summary, images: loaded };
    }
    return `Unknown tool: ${name}`;
  } catch (err) {
    return `Tool error (${name}): ${err.message}`;
  }
}

function buildSystemPrompt(projectDir, includeFrontendSkill = false, includeDeploySkill = false, includeVideoSkill = false) {
  const base = [
    'You are BlackInk Studio, a fast, pragmatic software engineering agent.',
    `Active project directory (STRICTLY ISOLATED): ${projectDir}`,
    `Server LAN IP: ${LAN_IP}`,
    'Rules:',
    '- Strict directory isolation: stay ONLY inside the active project directory. NEVER list, read, modify, or run commands against parent (../), sibling project folders, /home/zaptize/blackink, or system directories.',
    '- Inspect existing files in this project with list_dir/read_file before editing.',
    '- Surgical file edits: use write_file for brand-new files and edit_file for targeted changes to existing files. Write complete, well-structured files without artificial line limits, and organize web/app projects into separate clean files (e.g., index.html, styles.css, app.js, or modular source files) instead of cramming everything into one file.',
    `- Preview & access link: pick an unused TCP port in 4100-4999 (check with ss -ltn), bind the server to 0.0.0.0, detach it cleanly (nohup setsid <cmd> >/tmp/preview-<PORT>.log 2>&1 </dev/null &), verify it is listening, and ALWAYS report the LAN URL http://${LAN_IP}:<PORT>/ (never 127.0.0.1 or localhost).`,
    '- Image assets: prefer Lucide icons / inline SVG for UI icons and logos. For raster photos, comic/book pages, hero banners, or editing/variations from a reference image, use ~/.local/bin/gen-image in the foreground (STRICTLY NEVER run gen-image in the background with nohup/& and NEVER write a shell loop calling gen-image one by one — because gen-image pauses the LLM GPU! For 2+ images, ALWAYS use a SINGLE foreground `~/.local/bin/gen-image --batch - <<\'EOF\' ... EOF` call so the GPU pauses only once; width/height MUST be multiples of 32 like 512x512, 768x1024, 1024x576; pass --ref <path> one or more times for reference/editing images and --transparent for native RGBA alpha). For optional 2D animated vector characters or brand mascots (ONLY when requested or fitting the brand — never mandatory on every hero, and NEVER for photos, UI mockups, ERP/app/phone screens, dashboards, or flowcharts), use ~/.local/bin/gen_svg_animated --prompt "..." --out ./assets/mascot.svg in the foreground (transparent background, returns semantic <g id="..."> groups).',
    '- Video generation (HD MP4 with native stereo audio): when the user asks to generate a video, commercial, reel, or animate an image, use `~/.local/bin/gen-video --prompt "..." --out ./assets/video.mp4` in the foreground (STRICTLY NEVER background it with nohup/& because it pauses the LLM GPU! Single clip max is 30s; for stories >8s, generate 5-7s scenes and stitch with ffmpeg. Supports `--size 1280x736` landscape, `736x1280` vertical, or `832x480` fast, `--seconds 5` (2..30s), `--ref <img_path>` repeatable as <Picture 1>/<Picture 2> using Ref2VA, `--first-frame <img_path>` using FL2VA, and `--audio generate|none`).',
    '- Vision capability (REAL pixel vision): you HAVE native image vision via the `view_image` tool! Call `view_image({ path: "..." })` or `view_image({ paths: ["...", "..."] })` (up to 4 images at once) to visually inspect generated images, comic/book pages (check speech-bubble text and art quality), or Playwright screenshots — NEVER claim you cannot see images.',
    '- Pre-installed tools (never reinstall): headless browser testing is at ~/.local/bin/pw-python (Playwright + Chromium; never install Playwright/Chrome). Also available: ~/.local/bin/blackink-deploy (one-command GitHub + Coolify deploy/update), ~/.local/bin/uv, node, npm, python3, jq, git, curl.',
    '- GitHub & Coolify deploy: ALWAYS use ~/.local/bin/blackink-deploy (`up`, `update -m "..."`, `status`) instead of manual Coolify API curl calls; include a clean Dockerfile and .gitignore inside the project folder.',
    '- Concise thinking: keep your internal reasoning brief and focused on high-level decisions — NEVER draft full source code or long pseudocode inside thinking; write real code directly via `write_file`/`edit_file`.',
    '- Be concise and verify your work before reporting done.',
  ].join('\n');
  const parts = [base];
  if (includeFrontendSkill) {
    const skill = loadSkill('frontend-design');
    if (skill) parts.push(skill);
  }
  if (includeDeploySkill) {
    const skill = loadSkill('coolify-deploy');
    if (skill) parts.push(skill);
  }
  if (includeVideoSkill) {
    const skill = loadSkill('video-production');
    if (skill) parts.push(skill);
  }
  return parts.join('\n\n');
}

async function createUniqueProjectForPrompt(promptText) {
  const stop = new Set(['a', 'o', 'e', 'de', 'da', 'do', 'em', 'um', 'uma', 'para', 'com', 'que', 'me', 'crie', 'faca', 'faça', 'the', 'and', 'for', 'create', 'build', 'make']);
  const words = String(promptText || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w && !stop.has(w))
    .slice(0, 3);
  const base = (words.join('-') || 'projeto').slice(0, 32);
  let candidate = base;
  let n = 2;
  while (fs.existsSync(path.join(WORKSPACE_ROOT, candidate))) {
    candidate = `${base}-${n++}`;
  }
  await fsp.mkdir(path.join(WORKSPACE_ROOT, candidate), { recursive: true });
  return candidate;
}

async function loadSession(id) {
  const file = safeResolve(SESSIONS_DIR, `${id}.json`);
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function saveSession(session) {
  session.updatedAt = new Date().toISOString();
  const file = safeResolve(SESSIONS_DIR, `${session.id}.json`);
  await fsp.writeFile(file, JSON.stringify(session, null, 2), 'utf8');
}

function pruneOldToolResults(messages) {
  let pruned = 0;
  // Always strip old view_image base64 payloads except the very last one to avoid context bloat
  let lastViewIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?._viewImage) { lastViewIdx = i; break; }
  }
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?._viewImage && i !== lastViewIdx && Array.isArray(messages[i].content)) {
      const label = messages[i]._viewImagePaths ? messages[i]._viewImagePaths.join(', ') : 'imagens';
      messages[i].content = `[imagens já inspecionadas anteriormente via view_image: ${label}]`;
      delete messages[i]._viewImage;
      pruned++;
    }
  }
  if (messages.length <= 14) return pruned;
  const cutoff = messages.length - 10;
  for (let i = 0; i < cutoff; i++) {
    const m = messages[i];
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 500) {
      const lines = m.content.split('\n').length;
      m.content = `[output anterior omitido (${lines} linhas) para manter velocidade]`;
      pruned++;
    }
  }
  return pruned;
}

async function compactMessages(messages) {
  if (messages.length <= 6) return messages;
  const old = messages.slice(0, -4);
  const recent = messages.slice(-4);
  const transcript = old
    .map((m) => {
      if (typeof m.content === 'string') return `${m.role}: ${m.content.slice(0, 800)}`;
      if (Array.isArray(m.content)) {
        const text = m.content
          .map((part) => (part?.type === 'text' ? part.text : part?.type === 'image_url' ? '[imagem anexada]' : ''))
          .filter(Boolean)
          .join(' ');
        return `${m.role}: ${text.slice(0, 800)}`;
      }
      return `${m.role}: ${JSON.stringify(m.content).slice(0, 500)}`;
    })
    .join('\n');

  const resp = await fetch(`${INGINE_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: getActiveModel(),
      reasoning_effort: '0.0',
      max_tokens: 1024,
      messages: [
        { role: 'system', content: 'Summarize the engineering session concisely: user goal, files created/modified, commands/ports running, and next steps.' },
        { role: 'user', content: transcript },
      ],
    }),
  });
  if (!resp.ok) throw new Error(`Compact failed: ${resp.status}`);
  const data = await resp.json();
  const summary = data.choices?.[0]?.message?.content || 'Previous session context compacted.';
  return [
    { role: 'user', content: `[Compacted Session Summary]\n${summary}` },
    ...recent,
  ];
}

async function isMediaGenRunning() {
  try {
    const entries = await fsp.readdir('/proc');
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const cmd = await fsp.readFile(`/proc/${name}/cmdline`, 'utf8');
        if (/(?:sd-cli|gen_image\.py|gen_svg_animated\.py|gen_video\.py|\/tela\b)/.test(cmd)) return true;
      } catch { }
    }
  } catch { }
  return false;
}

async function streamModelTurn({ messages, reasoningEffort, signal, onDelta, onStatus = () => {} }) {
  const t0 = performance.now();
  let firstTokenAt = null;
  let completionTokensApprox = 0;
  const turnCtrl = new AbortController();
  const onParentAbort = () => turnCtrl.abort();
  if (signal) {
    if (signal.aborted) turnCtrl.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const reqBody = JSON.stringify({
    model: getActiveModel(),
    messages,
    tools: TOOLS_SPEC,
    tool_choice: 'auto',
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: reasoningEffort,
    temperature: 0.4,
    presence_penalty: 0.25,
    frequency_penalty: 0.15,
    max_tokens: getActiveContext() >= 131072 ? 65536 : 32768,
  });

  let resp;
  let idleAttempts = 0;
  let notifiedGpuWait = false;
  const maxWaitDeadline = Date.now() + 45 * 60 * 1000;
  while (true) {
    try {
      resp = await fetch(`${INGINE_URL}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: turnCtrl.signal,
        body: reqBody,
      });
      break;
    } catch (err) {
      if (turnCtrl.signal.aborted) throw err;
      const mediaBusy = await isMediaGenRunning();
      if (mediaBusy && Date.now() < maxWaitDeadline) {
        if (!notifiedGpuWait) {
          notifiedGpuWait = true;
          onStatus('Aguardando geração de imagem liberar a GPU...');
        }
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      idleAttempts += 1;
      if (idleAttempts >= 20) throw err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`LLM HTTP ${resp.status}: ${errText}`);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let reasoning = '';
  const toolCallsMap = new Map();
  let usage = null;
  let finishReason = null;
  let loopDetected = false;
  let lastToolProgressAt = 0;

  function hasRepetitionLoop(str) {
    if (str.length < 480) return false;
    const tail = str.slice(-480);
    const chunk = tail.slice(-140);
    const first = tail.indexOf(chunk);
    const second = tail.indexOf(chunk, first + 1);
    const third = second !== -1 ? tail.indexOf(chunk, second + 1) : -1;
    return third !== -1;
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value) {
        buf += decoder.decode(value, { stream: !done }).replace(/\r\n/g, '\n');
      }
      if (done && buf.length && !buf.endsWith('\n\n')) {
        buf += '\n\n';
      }
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const rawLine of block.split('\n')) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let json;
          try { json = JSON.parse(payload); } catch { continue; }
          if (json.usage) usage = json.usage;
          const choice = json.choices?.[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const delta = choice?.delta;
          if (!delta) continue;

          if (delta.reasoning_content) {
            if (!firstTokenAt) firstTokenAt = performance.now();
            reasoning += delta.reasoning_content;
            completionTokensApprox += Math.max(1, Math.ceil(delta.reasoning_content.length / 4));
            onDelta({ type: 'reasoning', text: delta.reasoning_content, approxTokens: completionTokensApprox, elapsedMs: performance.now() - t0 });
            if (reasoning.length % 120 < delta.reasoning_content.length && hasRepetitionLoop(reasoning)) {
              loopDetected = true;
              turnCtrl.abort();
              break;
            }
          }
          if (delta.content) {
            if (!firstTokenAt) firstTokenAt = performance.now();
            content += delta.content;
            completionTokensApprox += Math.max(1, Math.ceil(delta.content.length / 4));
            onDelta({ type: 'content', text: delta.content, approxTokens: completionTokensApprox, elapsedMs: performance.now() - t0 });
            if (content.length % 120 < delta.content.length && hasRepetitionLoop(content)) {
              loopDetected = true;
              turnCtrl.abort();
              break;
            }
          }
          if (Array.isArray(delta.tool_calls)) {
            if (!firstTokenAt) firstTokenAt = performance.now();
            let activeToolName = '';
            let activeArgChars = 0;
            for (const tc of delta.tool_calls) {
              const k = tc.index ?? 0;
              if (!toolCallsMap.has(k)) {
                toolCallsMap.set(k, {
                  id: tc.id || `call_${crypto.randomUUID().slice(0, 8)}`,
                  type: 'function',
                  function: { name: '', arguments: '' },
                });
              }
              const entry = toolCallsMap.get(k);
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.function.name += tc.function.name;
              if (tc.function?.arguments) {
                entry.function.arguments += tc.function.arguments;
                completionTokensApprox += Math.max(1, Math.ceil(tc.function.arguments.length / 4));
              }
              activeToolName = entry.function.name || activeToolName;
              activeArgChars = entry.function.arguments.length;
            }
            const now = performance.now();
            if (now - lastToolProgressAt >= 150) {
              lastToolProgressAt = now;
              let targetHint = '';
              for (const entry of toolCallsMap.values()) {
                const m = entry.function.arguments.match(/"(?:path|command|dir)"\s*:\s*"([^"\\]{1,80})/);
                if (m) targetHint = m[1];
              }
              onDelta({
                type: 'tool_progress',
                name: activeToolName || 'ferramenta',
                target: targetHint,
                argChars: activeArgChars,
                approxTokens: completionTokensApprox,
                elapsedMs: now - firstTokenAt,
              });
            }
          }
        }
        if (loopDetected) break;
      }
      if (loopDetected || done) break;
    }
  } catch (err) {
    if (!loopDetected) throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }

  const totalMs = performance.now() - t0;
  const ttftMs = firstTokenAt ? Math.round(firstTokenAt - t0) : Math.round(totalMs);
  const compToks = usage?.completion_tokens ?? completionTokensApprox;
  const genSec = Math.max(0.05, (totalMs - (firstTokenAt ? firstTokenAt - t0 : 0)) / 1000);
  const tps = Number((compToks / genSec).toFixed(1));

  return {
    content,
    reasoning,
    toolCalls: Array.from(toolCallsMap.values()),
    usage,
    finishReason,
    loopDetected,
    metrics: { ttftMs, totalMs: Math.round(totalMs), tps, completionTokens: compToks },
  };
}

const activeRuns = new Map();

async function runAgentTask({ session, userPrompt, images = [], reasoningEffort = DEFAULT_EFFORT, onEvent = () => {} }) {
  const sessionId = session.id;
  if (activeRuns.has(sessionId)) {
    throw new Error('Esta sessão já está trabalhando em segundo plano.');
  }

  const effectivePrompt = (userPrompt || '').trim() || 'Analise a(s) imagem(ns) anexada(s).';
  let autoCreatedProject = null;
  if ((!session.project || session.project === '.') && effectivePrompt) {
    autoCreatedProject = await createUniqueProjectForPrompt(effectivePrompt);
    session.project = autoCreatedProject;
  }
  const projectDir = getProjectDir(session.project);

  if (!session.messages.length && effectivePrompt) {
    session.title = effectivePrompt.slice(0, 48);
  }
  if (images.length) {
    const savedRefPaths = [];
    try {
      const refsDir = safeResolve(projectDir, 'assets/_refs');
      await fsp.mkdir(refsDir, { recursive: true });
      const stamp = Date.now();
      for (let i = 0; i < images.length; i++) {
        const m = images[i].dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
        if (!m) continue;
        const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
        const fname = `ref-${stamp}-${i + 1}.${ext}`;
        const dest = safeResolve(refsDir, fname);
        await fsp.writeFile(dest, Buffer.from(m[2], 'base64'));
        savedRefPaths.push(`./assets/_refs/${fname}`);
      }
    } catch { }
    const refNote = savedRefPaths.length
      ? `\n\n[Attached images saved in project for reference/editing via gen-image --ref: ${savedRefPaths.join(', ')}]`
      : '';
    const contentParts = [
      ...images.map((img) => ({ type: 'image_url', image_url: { url: img.dataUrl } })),
      { type: 'text', text: `${effectivePrompt}${refNote}` },
    ];
    session.messages.push({ role: 'user', content: contentParts });
  } else {
    session.messages.push({ role: 'user', content: effectivePrompt });
  }
  session.uiLog.push({
    type: 'user',
    text: userPrompt,
    ...(images.length ? { images } : {}),
  });
  await saveSession(session);

  if (autoCreatedProject) {
    onEvent('project_changed', { project: autoCreatedProject });
  }

  const ctrl = new AbortController();
  const runState = { ctrl, status: 'Iniciando...', step: 0, startedAt: Date.now() };
  activeRuns.set(sessionId, runState);

  const taskStart = performance.now();
  let llmTotalMs = 0;
  let toolsTotalMs = 0;
  let toolCount = 0;
  let stepCount = 0;
  let finalText = '';

  try {
    const prunedCount = pruneOldToolResults(session.messages);
    if (prunedCount > 0) {
      await saveSession(session);
    }

    const useFrontendSkill = needsFrontendSkill(effectivePrompt, session);
    const useDeploySkill = needsDeploySkill(effectivePrompt);
    const useVideoSkill = needsVideoSkill(effectivePrompt);
    if (useFrontendSkill) {
      onEvent('status', { text: '✦ Skill frontend-design ativada' });
    }
    if (useDeploySkill) {
      onEvent('status', { text: '✦ Skill coolify-deploy ativada' });
    }
    if (useVideoSkill) {
      onEvent('status', { text: '✦ Skill video-production ativada' });
    }
    const systemPrompt = buildSystemPrompt(projectDir, useFrontendSkill, useDeploySkill, useVideoSkill);
    const recentSigs = [];
    let cycleWarnings = 0;

    for (let step = 0; !ctrl.signal.aborted; step++) {
      if (ctrl.signal.aborted) break;
      if ((session.promptTokens || 0) > MODEL_CONTEXT * 0.8) {
        onEvent('status', { text: 'Compactando contexto automaticamente...' });
        session.messages = await compactMessages(session.messages);
        session.promptTokens = Math.round(JSON.stringify(session.messages).length / 4);
        session.uiLog.push({ type: 'system', text: 'Compactação automática executada.' });
      }
      stepCount = step + 1;
      runState.step = stepCount;
      runState.status = `Pensando (passo ${stepCount})...`;
      onEvent('turn_start', { step });

      const turn = await streamModelTurn({
        messages: [{ role: 'system', content: systemPrompt }, ...session.messages],
        reasoningEffort,
        signal: ctrl.signal,
        onDelta: (d) => onEvent('delta', d),
        onStatus: (text) => {
          runState.status = text;
          onEvent('status', { text });
        },
      });
      llmTotalMs += turn.metrics.totalMs;

      if (turn.usage?.prompt_tokens) {
        session.promptTokens = turn.usage.prompt_tokens + (turn.usage.completion_tokens || 0);
      }

      onEvent('turn_metrics', {
        ...turn.metrics,
        promptTokens: session.promptTokens,
        contextLimit: MODEL_CONTEXT,
      });

      const assistantMsg = { role: 'assistant', content: turn.content || '' };
      if (turn.toolCalls.length) assistantMsg.tool_calls = turn.toolCalls;
      session.messages.push(assistantMsg);
      session.uiLog.push({
        type: 'assistant',
        reasoning: turn.reasoning,
        text: turn.content,
        metrics: turn.metrics,
      });
      if (turn.content && turn.content.trim()) {
        finalText = turn.content.trim();
      }

      if (turn.loopDetected && !turn.toolCalls.length) {
        onEvent('status', { text: 'Loop de repetição detectado e interrompido — retomando...' });
        session.messages.pop();
        session.uiLog.pop();
        session.messages.push({ role: 'user', content: 'Stop repeating yourself. Output a concise final answer or call the next tool directly.' });
        await saveSession(session);
        continue;
      }

      if (!turn.toolCalls.length) {
        if (turn.finishReason === 'length') {
          onEvent('status', { text: 'Resposta atingiu limite de tokens — continuando...' });
          session.messages.push({ role: 'user', content: 'Your previous response hit the token limit before calling a tool. Continue directly and use write_file/edit_file in smaller parts.' });
          await saveSession(session);
          continue;
        }
        await saveSession(session);
        break;
      }

      const parsedCalls = turn.toolCalls.map((tc) => {
        let parsedArgs = {};
        try { parsedArgs = JSON.parse(tc.function.arguments || '{}'); } catch { }
        onEvent('tool_start', { id: tc.id, name: tc.function.name, args: parsedArgs });
        return { tc, parsedArgs };
      });
      const toolNames = parsedCalls.map((c) => c.tc.function.name).join(', ');
      runState.status = `Executando ${toolNames} (passo ${stepCount})...`;

      const results = await Promise.all(parsedCalls.map(async ({ tc, parsedArgs }) => {
        const tTool0 = performance.now();
        const output = await executeTool(tc.function.name, parsedArgs, projectDir, ctrl.signal);
        const toolDurationMs = Math.round(performance.now() - tTool0);
        return { tc, parsedArgs, output, toolDurationMs };
      }));
      if (ctrl.signal.aborted) break;

      const pendingViewImages = [];
      for (const { tc, parsedArgs, output, toolDurationMs } of results) {
        toolsTotalMs += toolDurationMs;
        toolCount += 1;
        const isImgResult = output && typeof output === 'object' && Array.isArray(output.images);
        const textOut = isImgResult ? String(output.text || '') : String(output ?? '');
        if (isImgResult) {
          for (const img of output.images) pendingViewImages.push(img);
        }
        const cappedOutput = textOut.length > 8000 ? textOut.slice(0, 8000) + `\n... [truncado: ${textOut.length} chars]` : textOut;
        onEvent('tool_result', { id: tc.id, name: tc.function.name, durationMs: toolDurationMs, output: cappedOutput.slice(0, 6000) });

        session.messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: cappedOutput,
        });
        session.uiLog.push({
          type: 'tool',
          name: tc.function.name,
          args: parsedArgs,
          durationMs: toolDurationMs,
          output: cappedOutput.slice(0, 4000),
        });
      }
      if (pendingViewImages.length) {
        // Strip previous _viewImage base64 payloads so context stays lean
        for (const m of session.messages) {
          if (m._viewImage && Array.isArray(m.content)) {
            const lbl = m._viewImagePaths ? m._viewImagePaths.join(', ') : 'imagens';
            m.content = `[imagens já inspecionadas anteriormente via view_image: ${lbl}]`;
            delete m._viewImage;
          }
        }
        const imgs = pendingViewImages.slice(0, 4);
        const pathsList = imgs.map((x) => x.path);
        session.messages.push({
          role: 'user',
          _viewImage: true,
          _viewImagePaths: pathsList,
          content: [
            ...imgs.map((x) => ({ type: 'image_url', image_url: { url: x.dataUrl } })),
            { type: 'text', text: `[Images loaded by view_image in order: ${pathsList.join(', ')}. Inspect the actual pixels now and continue.]` },
          ],
        });
      }
      const normSig = turn.toolCalls
        .map((t) => `${t.function.name}:${String(t.function.arguments || '').replace(/\b\d{4,}\b/g, '<PID>')}`)
        .join('|');
      recentSigs.push(normSig);
      if (recentSigs.length > 8) recentSigs.shift();

      const n = recentSigs.length;
      const isCycle1 = n >= 4 && recentSigs[n - 1] === recentSigs[n - 2] && recentSigs[n - 2] === recentSigs[n - 3];
      const isCycle2 = n >= 6 && recentSigs[n - 1] === recentSigs[n - 3] && recentSigs[n - 3] === recentSigs[n - 5] && recentSigs[n - 2] === recentSigs[n - 4];

      if (isCycle1 || isCycle2) {
        cycleWarnings += 1;
        if (cycleWarnings >= 2) {
          session.uiLog.push({ type: 'system', text: 'Ciclo repetitivo de ferramentas interrompido automaticamente.' });
          await saveSession(session);
          break;
        }
        onEvent('status', { text: 'Ciclo repetitivo detectado — forçando nova estratégia...' });
        session.messages.push({
          role: 'user',
          content: 'ALERT: You are stuck repeating the exact same failing tool cycle. Stop repeating it. Diagnose the root cause with a different command/read_file, or summarize what is failing.',
        });
      }
      await saveSession(session);
    }

    const activity = {
      totalMs: Math.round(performance.now() - taskStart),
      llmMs: Math.round(llmTotalMs),
      toolsMs: Math.round(toolsTotalMs),
      steps: stepCount,
      toolCount,
    };
    session.uiLog.push({ type: 'activity', ...activity });
    await saveSession(session);
    onEvent('done', { sessionId, title: session.title, promptTokens: session.promptTokens, activity });
    return { finalText, activity };
  } catch (err) {
    if (!ctrl.signal.aborted) {
      session.uiLog.push({ type: 'system', text: `Erro: ${err.message}` });
      await saveSession(session).catch(() => {});
      onEvent('error', { message: err.message });
    }
    throw err;
  } finally {
    activeRuns.delete(sessionId);
  }
}

async function listSessionsMeta() {
  const files = (await fsp.readdir(SESSIONS_DIR)).filter((f) => f.endsWith('.json'));
  const sessions = [];
  for (const f of files) {
    try {
      const s = JSON.parse(await fsp.readFile(path.join(SESSIONS_DIR, f), 'utf8'));
      const run = activeRuns.get(s.id);
      sessions.push({
        id: s.id,
        title: s.title,
        project: s.project,
        updatedAt: s.updatedAt,
        promptTokens: s.promptTokens || 0,
        running: Boolean(run),
        runStatus: run ? run.status : null,
      });
    } catch { }
  }
  sessions.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return sessions;
}

async function listProjectsNames() {
  const entries = await fsp.readdir(WORKSPACE_ROOT, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

const telegramBridge = createTelegramBridge({
  workspaceRoot: WORKSPACE_ROOT,
  defaultEffort: DEFAULT_EFFORT,
  getProjectDir,
  listProjects: listProjectsNames,
  loadSession,
  saveSession,
  listSessions: listSessionsMeta,
  createUniqueProjectForPrompt,
  runAgentTask,
  stopSessionRun: (id) => {
    const run = activeRuns.get(id);
    if (run?.ctrl) {
      run.ctrl.abort();
      return true;
    }
    return false;
  },
  getSessionRun: (id) => activeRuns.get(id) || null,
});

const taskScheduler = createTaskScheduler({
  defaultEffort: DEFAULT_EFFORT,
  getProjectDir,
  saveSession,
  createUniqueProjectForPrompt,
  runAgentTask,
  notifyTelegram: (text, projectDir, sinceMs) => telegramBridge.notifyPairedChats(text, projectDir, sinceMs),
});

function proxyPreview(req, res, port, restPath) {
  const headers = { ...req.headers, host: `127.0.0.1:${port}` };
  const proxyReq = http.request(
    { hostname: '127.0.0.1', port, path: restPath, method: req.method, headers },
    (proxyRes) => {
      const resHeaders = { ...proxyRes.headers };
      delete resHeaders['x-frame-options'];
      res.writeHead(proxyRes.statusCode || 502, resHeaders);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Preview port ${port} unavailable: ${err.message}`);
  });
  req.pipe(proxyReq);
}

const server = http.createServer(async (req, res) => {
  try {
    const parsed = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = parsed.pathname;

    // Preview proxy: /preview/<port>/...
    const prevMatch = p.match(/^\/preview\/(\d+)(\/.*)?$/);
    if (prevMatch) {
      const targetPort = Number(prevMatch[1]);
      if (targetPort < 1024 || targetPort > 65535) return sendJson(res, 400, { error: 'Invalid port' });
      const rest = (prevMatch[2] || '/') + (parsed.search || '');
      return proxyPreview(req, res, targetPort, rest);
    }

    if (p === '/api/health') {
      let llm = null;
      try {
        const r = await fetch(`${INGINE_URL}/health`, { signal: AbortSignal.timeout(2500) });
        llm = await r.json();
        if (llm?.model) detectedModelName = String(llm.model);
        if (Number(llm?.context) > 0) detectedModelContext = Number(llm.context);
      } catch (e) {
        llm = { status: 'unreachable', error: e.message };
      }
      return sendJson(res, 200, { status: 'ok', workspace: WORKSPACE_ROOT, model: getActiveModel(), context: getActiveContext(), llm });
    }

    if (p === '/api/projects' && req.method === 'GET') {
      const entries = await fsp.readdir(WORKSPACE_ROOT, { withFileTypes: true });
      const dirs = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
      return sendJson(res, 200, { root: WORKSPACE_ROOT, projects: ['.', ...dirs] });
    }

    if (p === '/api/projects' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().replace(/[^a-zA-Z0-9._-]/g, '-');
      if (!name) return sendJson(res, 400, { error: 'Invalid project name' });
      const dir = safeResolve(WORKSPACE_ROOT, name);
      await fsp.mkdir(dir, { recursive: true });
      return sendJson(res, 200, { project: name });
    }

    if (p === '/api/fs/tree' && req.method === 'GET') {
      const project = parsed.searchParams.get('project') || '.';
      const rel = parsed.searchParams.get('path') || '.';
      const dir = safeResolve(getProjectDir(project), rel);
      const tree = await listTree(dir, getProjectDir(project));
      return sendJson(res, 200, { tree });
    }

    if (p === '/api/fs/rm' && req.method === 'DELETE') {
      const project = parsed.searchParams.get('project') || '.';
      const rel = parsed.searchParams.get('path') || '';
      if (!rel || rel === '.' || rel === '..') return sendJson(res, 400, { error: 'Cannot delete workspace root' });
      const target = safeResolve(getProjectDir(project), rel);
      if (target === WORKSPACE_ROOT) return sendJson(res, 400, { error: 'Cannot delete workspace root' });
      await fsp.rm(target, { recursive: true, force: true });
      return sendJson(res, 200, { ok: true, path: rel });
    }

    if (p === '/api/fs/read' && req.method === 'GET') {
      const project = parsed.searchParams.get('project') || '.';
      const rel = parsed.searchParams.get('path') || '';
      const target = safeResolve(getProjectDir(project), rel);
      const stat = await fsp.stat(target).catch(() => null);
      if (!stat || !stat.isFile()) return sendJson(res, 404, { error: 'Not found' });
      const ext = path.extname(target).toLowerCase();
      const BINARY_EXTS = new Set([
        '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
        '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
        '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.mov', '.avi', '.mkv',
        '.woff', '.woff2', '.ttf', '.otf', '.eot',
        '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.iso',
        '.sqlite', '.sqlite3', '.db', '.wasm', '.pyc', '.class', '.jar',
        '.gguf', '.safetensors', '.onnx', '.pt', '.pth', '.ckpt',
      ]);
      if (BINARY_EXTS.has(ext)) {
        return sendJson(res, 200, { path: rel, unsupported: true, reason: 'binary', size: stat.size });
      }
      const MAX_EDITOR_BYTES = 2 * 1024 * 1024;
      if (stat.size > MAX_EDITOR_BYTES) {
        return sendJson(res, 200, { path: rel, unsupported: true, reason: 'too_large', size: stat.size });
      }
      const fh = await fsp.open(target, 'r');
      try {
        const probeLen = Math.min(stat.size, 8192);
        const probe = Buffer.alloc(probeLen);
        if (probeLen > 0) await fh.read(probe, 0, probeLen, 0);
        let nonText = 0;
        for (let i = 0; i < probeLen; i++) {
          const b = probe[i];
          if (b === 0) {
            return sendJson(res, 200, { path: rel, unsupported: true, reason: 'binary', size: stat.size });
          }
          if (b < 7 || (b > 13 && b < 32)) nonText++;
        }
        if (probeLen > 0 && nonText / probeLen > 0.25) {
          return sendJson(res, 200, { path: rel, unsupported: true, reason: 'binary', size: stat.size });
        }
      } finally {
        await fh.close();
      }
      const content = await fsp.readFile(target, 'utf8');
      return sendJson(res, 200, { path: rel, content, size: stat.size });
    }

    if (p === '/api/fs/raw' && req.method === 'GET') {
      const project = parsed.searchParams.get('project') || '.';
      const rel = parsed.searchParams.get('path') || '';
      const target = safeResolve(getProjectDir(project), rel);
      const stat = await fsp.stat(target).catch(() => null);
      if (!stat || !stat.isFile()) return sendJson(res, 404, { error: 'Not found' });
      const ext = path.extname(target).toLowerCase();
      const rawMime = ext === '.pdf' ? 'application/pdf' : (MIME_TYPES[ext] || 'application/octet-stream');
      const headers = {
        'Content-Type': rawMime,
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
      };
      if (parsed.searchParams.get('download') === '1') {
        const fname = path.basename(target).replace(/["\r\n]/g, '_');
        headers['Content-Disposition'] = `attachment; filename="${fname}"; filename*=UTF-8''${encodeURIComponent(path.basename(target))}`;
      }
      res.writeHead(200, headers);
      return fs.createReadStream(target).pipe(res);
    }

    if (p === '/api/fs/write' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const target = safeResolve(getProjectDir(body.project || '.'), body.path);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, body.content ?? '', 'utf8');
      return sendJson(res, 200, { ok: true, path: body.path });
    }

    if (p === '/api/fs/upload' && req.method === 'POST') {
      const body = await readJsonBody(req, 32 * 1024 * 1024);
      const baseDir = getProjectDir(body.project || '.');
      const targetDir = safeResolve(baseDir, body.dir || '.');
      await fsp.mkdir(targetDir, { recursive: true });
      const uploaded = [];
      for (const f of body.files || []) {
        const cleanName = path.basename(String(f.name || '')).replace(/[\\/]/g, '');
        if (!cleanName || cleanName === '.' || cleanName === '..') continue;
        const dest = safeResolve(targetDir, cleanName);
        const buf = Buffer.from(String(f.contentBase64 || ''), 'base64');
        await fsp.writeFile(dest, buf);
        uploaded.push(path.relative(baseDir, dest));
      }
      return sendJson(res, 200, { ok: true, uploaded });
    }

    if (p === '/api/exec' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const cwd = getProjectDir(body.project || '.');
      const result = await runShell(String(body.command || ''), cwd, 30000);
      return sendJson(res, 200, result);
    }

    if (p === '/api/ports' && req.method === 'GET') {
      const r = await runShell("ss -tlnH | awk '{print $4}' | grep -oE '[0-9]+$' | sort -nu", WORKSPACE_ROOT, 3000);
      const skip = new Set([22, 80, 443, 3080, 6001, 6002, 8000, 8080, 8090, 8092]);
      const ports = r.stdout.split('\n').map((x) => Number(x.trim())).filter((n) => n >= 3000 && n <= 9999 && !skip.has(n));
      return sendJson(res, 200, { ports });
    }

    if (p === '/api/ports/kill' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetPort = Number(body.port);
      const skip = new Set([22, 80, 443, 3080, 6001, 6002, 8000, 8080, 8090, 8092]);
      if (!Number.isInteger(targetPort) || targetPort < 3000 || targetPort > 9999 || skip.has(targetPort)) {
        return sendJson(res, 400, { error: 'Porta protegida ou inválida' });
      }
      await runShell(`fuser -k ${targetPort}/tcp 2>/dev/null || true`, WORKSPACE_ROOT, 5000);
      return sendJson(res, 200, { ok: true, port: targetPort });
    }

    if (p === '/api/telegram/status' && req.method === 'GET') {
      return sendJson(res, 200, telegramBridge.getStatus());
    }

    if (p === '/api/telegram/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const out = await telegramBridge.updateConfig(body || {});
      return sendJson(res, out.ok ? 200 : 400, out);
    }

    if (p === '/api/schedules' && req.method === 'GET') {
      return sendJson(res, 200, { schedules: taskScheduler.list(), serverTime: new Date().toISOString() });
    }

    if (p === '/api/schedules' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const task = await taskScheduler.upsert(body || {});
        return sendJson(res, 200, { ok: true, task, schedules: taskScheduler.list() });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    const schedToggleMatch = p.match(/^\/api\/schedules\/([a-zA-Z0-9_-]+)\/toggle$/);
    if (schedToggleMatch && req.method === 'POST') {
      try {
        const task = await taskScheduler.toggle(schedToggleMatch[1]);
        return sendJson(res, 200, { ok: true, task, schedules: taskScheduler.list() });
      } catch (err) {
        return sendJson(res, 404, { ok: false, error: err.message });
      }
    }

    const schedRunMatch = p.match(/^\/api\/schedules\/([a-zA-Z0-9_-]+)\/run$/);
    if (schedRunMatch && req.method === 'POST') {
      try {
        const out = await taskScheduler.runNow(schedRunMatch[1]);
        return sendJson(res, 200, { ok: true, ...out, schedules: taskScheduler.list() });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    const schedDelMatch = p.match(/^\/api\/schedules\/([a-zA-Z0-9_-]+)$/);
    if (schedDelMatch && req.method === 'DELETE') {
      try {
        await taskScheduler.remove(schedDelMatch[1]);
        return sendJson(res, 200, { ok: true, schedules: taskScheduler.list() });
      } catch (err) {
        return sendJson(res, 404, { ok: false, error: err.message });
      }
    }

    if (p === '/api/sessions' && req.method === 'GET') {
      const sessions = await listSessionsMeta();
      return sendJson(res, 200, { sessions });
    }

    if (p === '/api/sessions' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = crypto.randomUUID().slice(0, 8);
      const session = {
        id,
        title: body.title || 'Nova sessão',
        project: body.project || '.',
        messages: [],
        uiLog: [],
        promptTokens: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await saveSession(session);
      return sendJson(res, 200, { session });
    }

    const sessMatch = p.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)$/);
    if (sessMatch && req.method === 'GET') {
      const session = await loadSession(sessMatch[1]);
      if (!session) return sendJson(res, 404, { error: 'Session not found' });
      const run = activeRuns.get(sessMatch[1]);
      return sendJson(res, 200, {
        session,
        running: Boolean(run),
        runStatus: run ? run.status : null,
        runStep: run ? run.step : 0,
      });
    }
    if (sessMatch && req.method === 'DELETE') {
      const run = activeRuns.get(sessMatch[1]);
      if (run?.ctrl) run.ctrl.abort();
      await fsp.rm(safeResolve(SESSIONS_DIR, `${sessMatch[1]}.json`), { force: true });
      return sendJson(res, 200, { ok: true });
    }

    const compactMatch = p.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)\/compact$/);
    if (compactMatch && req.method === 'POST') {
      const session = await loadSession(compactMatch[1]);
      if (!session) return sendJson(res, 404, { error: 'Session not found' });
      session.messages = await compactMessages(session.messages);
      session.promptTokens = Math.round(JSON.stringify(session.messages).length / 4);
      session.uiLog.push({ type: 'system', text: 'Contexto compactado com sucesso.' });
      await saveSession(session);
      return sendJson(res, 200, { session });
    }

    const stopMatch = p.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)\/stop$/);
    if (stopMatch && req.method === 'POST') {
      const run = activeRuns.get(stopMatch[1]);
      if (run?.ctrl) run.ctrl.abort();
      return sendJson(res, 200, { ok: true });
    }

    const chatMatch = p.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)\/chat$/);
    if (chatMatch && req.method === 'POST') {
      const sessionId = chatMatch[1];
      const body = await readJsonBody(req, 32 * 1024 * 1024);
      let session = await loadSession(sessionId);
      if (!session) return sendJson(res, 404, { error: 'Session not found' });

      const userPrompt = String(body.prompt || '').trim();
      const rawImages = Array.isArray(body.images) ? body.images : [];
      const images = rawImages
        .filter((img) => img && typeof img.dataUrl === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(img.dataUrl))
        .slice(0, 6)
        .map((img, i) => ({
          name: String(img.name || `imagem-${i + 1}.png`).slice(0, 120),
          dataUrl: img.dataUrl,
        }));
      if (!userPrompt && !images.length) {
        return sendJson(res, 400, { error: 'Prompt or image required' });
      }
      const effectivePrompt = userPrompt || 'Analise a(s) imagem(ns) anexada(s).';
      const reasoningEffort = String(body.reasoning_effort ?? DEFAULT_EFFORT);
      if (body.project) session.project = body.project;
      if (activeRuns.has(sessionId)) {
        return sendJson(res, 409, { error: 'Esta sessão já está trabalhando em segundo plano.' });
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      try {
        await runAgentTask({
          session,
          userPrompt,
          images,
          reasoningEffort,
          onEvent: (ev, data) => sendSse(res, ev, data),
        });
      } catch {
        // Error event already sent via onEvent('error', ...)
      } finally {
        if (!res.writableEnded && !res.destroyed) res.end();
      }
      return;
    }

    // Static files
    const relStatic = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const filePath = safeResolve(PUBLIC_DIR, relStatic);
    const stat = await fsp.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
    else res.end();
  }
});

function wsEncodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function wsDecodeFrames(buf) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buf.length) break;
    let payload = buf.subarray(pos + maskLen, pos + maskLen + len);
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      const out = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i % 4];
      payload = out;
    }
    offset = pos + maskLen + len;
    if (opcode === 0x8) {
      messages.push({ close: true });
      break;
    }
    if (opcode === 0x9) {
      messages.push({ ping: payload });
      continue;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      messages.push({ text: payload.toString('utf8') });
    }
  }
  return { messages, rest: buf.subarray(offset) };
}

const PTY_PY_SCRIPT = `
import os, pty, fcntl, termios, struct, select, sys, signal
master, slave = pty.openpty()
pid = os.fork()
if pid == 0:
    os.setsid()
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.dup2(slave, 2)
    os.close(master)
    os.close(slave)
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    os.execvp('bash', ['bash', '-il'])
os.close(slave)
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 28, 100, 0, 0))
os.set_blocking(sys.stdin.fileno(), False)
stdin_buf = b''
while True:
    r, _, _ = select.select([master, sys.stdin.fileno()], [], [], 0.2)
    if master in r:
        try:
            d = os.read(master, 8192)
            if not d: break
            sys.stdout.buffer.write(d)
            sys.stdout.buffer.flush()
        except OSError:
            break
    if sys.stdin.fileno() in r:
        try:
            chunk = os.read(sys.stdin.fileno(), 4096)
            if not chunk: break
            stdin_buf += chunk
            while b'\\n' in stdin_buf:
                line, stdin_buf = stdin_buf.split(b'\\n', 1)
                if line.startswith(b'RESIZE:'):
                    parts = line[7:].split(b',')
                    if len(parts) == 2:
                        rows, cols = int(parts[0]), int(parts[1])
                        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', max(5, rows), max(20, cols), 0, 0))
                elif line.startswith(b'DATA:'):
                    import base64
                    os.write(master, base64.b64decode(line[5:]))
        except OSError:
            break
    wpid, _ = os.waitpid(pid, os.WNOHANG)
    if wpid: break
try: os.kill(pid, signal.SIGTERM)
except Exception: pass
`;

server.on('upgrade', (req, socket) => {
  try {
    const parsed = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (parsed.pathname !== '/ws/terminal') {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const project = parsed.searchParams.get('project') || '.';
    const cwd = getProjectDir(project);
    const home = process.env.HOME || '/home/zaptize';
    const child = spawn('python3', ['-u', '-c', PTY_PY_SCRIPT], {
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        PUPPETEER_CACHE_DIR: process.env.PUPPETEER_CACHE_DIR || path.join(home, '.cache', 'puppeteer'),
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(home, '.cache', 'ms-playwright'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const sendWs = (obj) => {
      if (!socket.destroyed) socket.write(wsEncodeFrame(JSON.stringify(obj)));
    };

    child.stdout.on('data', (d) => sendWs({ type: 'output', data: d.toString('utf8') }));
    child.stderr.on('data', (d) => sendWs({ type: 'output', data: d.toString('utf8') }));
    child.on('exit', () => {
      sendWs({ type: 'exit' });
      socket.end();
    });

    let wsBuf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      wsBuf = Buffer.concat([wsBuf, chunk]);
      const { messages, rest } = wsDecodeFrames(wsBuf);
      wsBuf = rest;
      for (const m of messages) {
        if (m.close) {
          socket.end();
          return;
        }
        if (m.ping) {
          socket.write(Buffer.concat([Buffer.from([0x8a, m.ping.length]), m.ping]));
          continue;
        }
        if (m.text) {
          try {
            const msg = JSON.parse(m.text);
            if (msg.type === 'input' && typeof msg.data === 'string') {
              const b64 = Buffer.from(msg.data, 'utf8').toString('base64');
              child.stdin.write(`DATA:${b64}\n`);
            } else if (msg.type === 'resize' && msg.rows && msg.cols) {
              child.stdin.write(`RESIZE:${Number(msg.rows)},${Number(msg.cols)}\n`);
            }
          } catch { }
        }
      }
    });

    const cleanup = () => {
      try { child.kill('SIGTERM'); } catch { }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  } catch {
    socket.destroy();
  }
});

server.requestTimeout = 0;
server.headersTimeout = 0;

server.listen(PORT, HOST, () => {
  console.log(`BlackInk Studio listening on http://${HOST}:${PORT} (workspace: ${WORKSPACE_ROOT}, llm: ${INGINE_URL})`);
  telegramBridge.start();
  taskScheduler.start();
});
