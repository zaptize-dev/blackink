const state = {
  project: '.',
  sessionId: null,
  effort: 'medium',
  running: false,
  contextLimit: 106496,
  activeFile: null,
  fileDirty: false,
  pendingImages: [],
  modelName: '',
};

const $ = (id) => document.getElementById(id);

function showModal({ title, message, mode = 'confirm', defaultValue = '', placeholder = '', confirmLabel = 'Confirmar', danger = false }) {
  return new Promise((resolve) => {
    const backdrop = $('uiModalBackdrop');
    const titleEl = $('uiModalTitle');
    const msgEl = $('uiModalMsg');
    const inputEl = $('uiModalInput');
    const cancelBtn = $('uiModalCancel');
    const okBtn = $('uiModalConfirm');

    titleEl.textContent = title || 'BlackInk Studio';
    msgEl.textContent = message || '';
    okBtn.textContent = confirmLabel;
    okBtn.className = danger ? 'btn-stop' : 'btn-send';

    if (mode === 'prompt') {
      inputEl.classList.remove('hidden');
      inputEl.value = defaultValue;
      inputEl.placeholder = placeholder;
    } else {
      inputEl.classList.add('hidden');
    }

    if (mode === 'alert') {
      cancelBtn.classList.add('hidden');
    } else {
      cancelBtn.classList.remove('hidden');
    }

    backdrop.classList.remove('hidden');
    setTimeout(() => {
      if (mode === 'prompt') { inputEl.focus(); inputEl.select(); }
      else okBtn.focus();
    }, 10);

    const cleanup = (val) => {
      backdrop.classList.add('hidden');
      window.removeEventListener('keydown', onKey);
      cancelBtn.onclick = null;
      okBtn.onclick = null;
      backdrop.onclick = null;
      resolve(val);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') cleanup(mode === 'prompt' ? null : false);
      if (e.key === 'Enter') {
        e.preventDefault();
        cleanup(mode === 'prompt' ? inputEl.value : true);
      }
    };

    window.addEventListener('keydown', onKey);
    cancelBtn.onclick = () => cleanup(mode === 'prompt' ? null : false);
    okBtn.onclick = () => cleanup(mode === 'prompt' ? inputEl.value : true);
    backdrop.onclick = (e) => {
      if (e.target === backdrop) cleanup(mode === 'prompt' ? null : false);
    };
  });
}

const uiConfirm = (title, message, confirmLabel = 'Excluir', danger = true) =>
  showModal({ title, message, mode: 'confirm', confirmLabel, danger });
const uiPrompt = (title, message, placeholder = '') =>
  showModal({ title, message, mode: 'prompt', placeholder, confirmLabel: 'Criar', danger: false });
const uiAlert = (title, message) =>
  showModal({ title, message, mode: 'alert', confirmLabel: 'OK', danger: false });

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function normalizeUrl(raw) {
  const cleaned = raw.replace(/[.,;:!?)]+$/, '');
  const trailing = raw.slice(cleaned.length);
  const m = cleaned.match(/^https?:\/\/(?:127\.0\.0\.1|localhost)(:\d+.*)?$/i);
  const finalUrl = m ? `http://${window.location.hostname}${m[1] || ''}` : cleaned;
  return { finalUrl, trailing };
}

function makeLink(url, label = null) {
  const { finalUrl, trailing } = normalizeUrl(url);
  const text = label || finalUrl;
  return `<a href="${finalUrl}" target="_blank" rel="noopener" style="color:var(--accent);text-decoration:underline">${text}</a>${trailing}`;
}

function renderMarkdown(md) {
  const blocks = [];
  let text = String(md || '');
  text = text.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    blocks.push(
      `<div class="code-wrap"><button type="button" class="code-copy" data-copy>Copiar</button><pre><code>${escapeHtml(code)}</code></pre></div>`
    );
    return `@@BLOCK_${idx}@@`;
  });
  let html = escapeHtml(text)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => makeLink(url, label))
    .replace(/`(https?:\/\/[^`\s]+)`/g, (_, url) => makeLink(url))
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(>])(https?:\/\/[^\s<)]+)/g, (_, prefix, url) => prefix + makeLink(url))
    .replace(/\n{2,}/g, '</p><p>')
    .replace(/\n/g, '<br/>');
  html = `<p>${html}</p>`;
  blocks.forEach((b, i) => {
    html = html.replace(`@@BLOCK_${i}@@`, b);
  });
  return html;
}

function formatDuration(ms) {
  if (ms == null) return '—';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

function summarizeToolArgs(name, args) {
  if (!args || typeof args !== 'object') return '';
  if (Array.isArray(args.paths) && args.paths.length) return args.paths.join(', ');
  if (args.path) return args.path;
  if (args.pattern) return `/${args.pattern}/`;
  if (args.command) return args.command;
  return JSON.stringify(args);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  return res.json();
}

async function refreshHealth() {
  try {
    const h = await api('/api/health');
    state.contextLimit = h.context || 106496;
    state.modelName = h.model || h.llm?.model || '';
    $('modelBadge').textContent = state.modelName || 'offline';
    document.querySelectorAll('.model-name-label').forEach((el) => {
      el.textContent = state.modelName || 'offline';
    });
    const ok = h.llm?.status === 'ok';
    $('healthDot').className = 'dot ' + (ok ? 'ok' : 'err');
    $('healthDot').title = ok ? 'ingine-serve online' : 'ingine-serve offline';
  } catch {
    $('healthDot').className = 'dot err';
  }
}

async function loadProjects() {
  const data = await api('/api/projects');
  const sel = $('projectSelect');
  sel.innerHTML = '';
  for (const p of data.projects) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = p === '.' ? 'workspace' : p;
    sel.appendChild(opt);
  }
  sel.value = state.project;
}

async function loadTree() {
  const data = await api(`/api/fs/tree?project=${encodeURIComponent(state.project)}`);
  const box = $('fileTree');
  box.innerHTML = '';

  function renderNodes(nodes, depth) {
    for (const n of nodes) {
      const row = document.createElement('div');
      row.className = 'tree-row' + (state.activeFile === n.path ? ' active' : '');
      row.style.paddingLeft = `${8 + depth * 12}px`;

      const label = document.createElement('span');
      label.className = 'tree-label';
      label.textContent = (n.type === 'dir' ? (n.children ? '▾ ' : '▸ ') : '  ') + n.name;

      const del = document.createElement('button');
      del.className = 'tree-del';
      del.title = n.type === 'dir' ? 'Excluir pasta' : 'Excluir arquivo';
      del.textContent = '×';
      del.onclick = async (e) => {
        e.stopPropagation();
        const kind = n.type === 'dir' ? 'pasta e todo o conteúdo' : 'arquivo';
        const ok = await uiConfirm(
          n.type === 'dir' ? 'Excluir pasta' : 'Excluir arquivo',
          `Tem certeza que deseja excluir ${kind} "${n.name}"?`,
          'Excluir',
          true,
        );
        if (!ok) return;
        const rm = await api(`/api/fs/rm?project=${encodeURIComponent(state.project)}&path=${encodeURIComponent(n.path)}`, { method: 'DELETE' });
        if (rm.error) {
          await uiAlert('Erro ao excluir', `Não foi possível excluir "${n.name}": ${rm.error}`);
          return;
        }
        if (state.activeFile && (state.activeFile === n.path || state.activeFile.startsWith(n.path + '/'))) {
          state.activeFile = null;
          state.fileDirty = false;
          $('activeFileLabel').textContent = 'Nenhum arquivo';
          $('codeEditor').value = '';
          $('imageViewer').classList.add('hidden');
          $('unsupportedViewer').classList.add('hidden');
          $('editorWrap').classList.remove('hidden');
          updateLineNumbers();
        }
        await loadProjects();
        loadTree();
      };

      row.onclick = async () => {
        if (n.type === 'dir') {
          if (!n.children) {
            const sub = await api(`/api/fs/tree?project=${encodeURIComponent(state.project)}&path=${encodeURIComponent(n.path)}`);
            n.children = sub.tree;
          } else {
            n.children = null;
          }
          box.innerHTML = '';
          renderNodes(data.tree, 0);
        } else {
          openFile(n.path);
        }
      };
      if (n.type === 'dir') {
        const up = document.createElement('button');
        up.className = 'tree-del';
        up.title = `Enviar arquivos para "${n.name}"`;
        up.textContent = '↑';
        up.onclick = (e) => {
          e.stopPropagation();
          triggerUpload(n.path);
        };
        row.append(label, up, del);
      } else {
        const dl = document.createElement('button');
        dl.className = 'tree-del';
        dl.title = `Baixar "${n.name}"`;
        dl.textContent = '↓';
        dl.onclick = (e) => {
          e.stopPropagation();
          triggerDownload(n.path);
        };
        row.append(label, dl, del);
      }
      box.appendChild(row);
      if (n.type === 'dir' && n.children) renderNodes(n.children, depth + 1);
    }
  }
  renderNodes(data.tree || [], 0);
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.ico']);
const BINARY_EXTS = new Set([
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.mov', '.avi', '.mkv',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.iso',
  '.sqlite', '.sqlite3', '.db', '.wasm', '.pyc', '.class', '.jar',
  '.gguf', '.safetensors', '.onnx', '.pt', '.pth', '.ckpt',
]);

function getRawFileUrl(relPath, download = false) {
  const base = `/api/fs/raw?project=${encodeURIComponent(state.project)}&path=${encodeURIComponent(relPath)}`;
  return download ? `${base}&download=1` : `${base}&t=${Date.now()}`;
}

function triggerDownload(relPath) {
  const a = document.createElement('a');
  a.href = getRawFileUrl(relPath, true);
  a.download = relPath.split('/').pop() || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function showUnsupportedFile(relPath, reason = 'binary', size = null) {
  const name = relPath.split('/').pop() || relPath;
  const sizeNote = size != null ? ` (${formatBytes(size)})` : '';
  $('editorWrap').classList.add('hidden');
  $('imageViewer').classList.add('hidden');
  $('unsupportedViewer').classList.remove('hidden');
  $('unsupportedTitle').textContent = name;
  $('unsupportedDesc').textContent = reason === 'too_large'
    ? `Este arquivo é muito grande${sizeNote} para ser aberto no editor de texto sem travar o navegador. Baixe-o para visualizar localmente.`
    : `O editor não suporta visualizar este tipo de arquivo${sizeNote}. Você pode baixá-lo ou abrir em uma nova aba.`;
  $('unsupportedDownloadBtn').href = getRawFileUrl(relPath, true);
  $('unsupportedDownloadBtn').download = name;
  $('unsupportedOpenRawBtn').href = getRawFileUrl(relPath, false);
  switchTab('editor');
  loadTree();
}

async function openFile(relPath) {
  const dotIdx = relPath.lastIndexOf('.');
  const ext = dotIdx !== -1 ? relPath.slice(dotIdx).toLowerCase() : '';
  state.activeFile = relPath;
  state.fileDirty = false;
  $('activeFileLabel').textContent = relPath;
  $('saveFileBtn').classList.add('hidden');

  if (IMAGE_EXTS.has(ext)) {
    const rawUrl = getRawFileUrl(relPath, false);
    const dlUrl = getRawFileUrl(relPath, true);
    $('editorWrap').classList.add('hidden');
    $('unsupportedViewer').classList.add('hidden');
    $('imageViewer').classList.remove('hidden');
    $('imageMetaText').textContent = 'Carregando...';
    $('imageOpenRaw').href = rawUrl;
    $('imageDownloadBtn').href = dlUrl;
    $('imageDownloadBtn').download = relPath.split('/').pop() || 'image';
    const img = $('imagePreviewEl');
    img.onload = () => {
      $('imageMetaText').textContent = `${relPath} · ${img.naturalWidth} × ${img.naturalHeight} px`;
    };
    img.onerror = () => {
      $('imageMetaText').textContent = `Erro ao carregar ${relPath}`;
    };
    img.src = rawUrl;
    switchTab('editor');
    loadTree();
    return;
  }

  if (BINARY_EXTS.has(ext)) {
    showUnsupportedFile(relPath, 'binary');
    return;
  }

  const data = await api(`/api/fs/read?project=${encodeURIComponent(state.project)}&path=${encodeURIComponent(relPath)}`);
  if (data.error) return;
  if (data.unsupported) {
    showUnsupportedFile(relPath, data.reason || 'binary', data.size);
    return;
  }
  $('imageViewer').classList.add('hidden');
  $('unsupportedViewer').classList.add('hidden');
  $('editorWrap').classList.remove('hidden');
  $('codeEditor').value = data.content || '';
  updateLineNumbers();
  syncEditorHighlight();
  switchTab('editor');
  loadTree();
}

const HL_KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
  'continue', 'default', 'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'import', 'from',
  'export', 'async', 'await', 'of', 'in', 'typeof', 'instanceof', 'void', 'delete', 'yield',
  'def', 'elif', 'except', 'raise', 'with', 'as', 'pass', 'lambda', 'global', 'nonlocal', 'assert',
  'true', 'false', 'null', 'undefined', 'True', 'False', 'None', 'self', 'this', 'super',
  'fi', 'then', 'done', 'esac', 'elif', 'local', 'echo', 'exit',
]);
const HL_TYPES = new Set([
  'window', 'document', 'console', 'Math', 'JSON', 'Promise', 'Array', 'Object', 'String', 'Number',
  'Boolean', 'Map', 'Set', 'Date', 'Error', 'THREE', 'fetch', 'URL', 'Buffer', 'process',
]);

function highlightCode(code, filePath = '') {
  const src = String(code || '');
  if (src.length > 250000) return escapeHtml(src);
  const ext = (filePath.split('.').pop() || '').toLowerCase();
  const isMarkup = ext === 'html' || ext === 'htm' || ext === 'svg' || ext === 'xml';
  const isCss = ext === 'css';
  const re = /(\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|\/\/[^\n]*|#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(<\/?[A-Za-z][A-Za-z0-9-]*)|(\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s)?\b)|(\b[A-Za-z_$][A-Za-z0-9_$-]*\b(?=\s*[:(]))|(\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;

  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) out += escapeHtml(src.slice(last, m.index));
    const [full, comment, str, tag, num, fnOrProp, word] = m;
    if (comment) {
      out += `<span class="hl-com">${escapeHtml(comment)}</span>`;
    } else if (str) {
      out += `<span class="hl-str">${escapeHtml(str)}</span>`;
    } else if (tag && isMarkup) {
      out += `<span class="hl-tag">${escapeHtml(tag)}</span>`;
    } else if (num) {
      out += `<span class="hl-num">${escapeHtml(num)}</span>`;
    } else if (fnOrProp) {
      const nextChar = src[re.lastIndex] === '(' ? 'hl-fn' : (isCss || isMarkup ? 'hl-attr' : 'hl-fn');
      out += `<span class="${nextChar}">${escapeHtml(fnOrProp)}</span>`;
    } else if (word) {
      if (HL_KEYWORDS.has(word)) out += `<span class="hl-kw">${escapeHtml(word)}</span>`;
      else if (HL_TYPES.has(word)) out += `<span class="hl-type">${escapeHtml(word)}</span>`;
      else if (isMarkup && src[re.lastIndex] === '=') out += `<span class="hl-attr">${escapeHtml(word)}</span>`;
      else out += escapeHtml(word);
    } else {
      out += escapeHtml(full);
    }
    last = re.lastIndex;
  }
  if (last < src.length) out += escapeHtml(src.slice(last));
  return out + (src.endsWith('\n') ? ' ' : '');
}

function syncEditorHighlight() {
  const code = $('codeEditor').value;
  $('codeHighlight').innerHTML = highlightCode(code, state.activeFile || '');
  $('codeHighlight').scrollTop = $('codeEditor').scrollTop;
  $('codeHighlight').scrollLeft = $('codeEditor').scrollLeft;
}

function updateLineNumbers() {
  const lines = ($('codeEditor').value.match(/\n/g) || []).length + 1;
  let s = '';
  for (let i = 1; i <= lines; i++) s += i + '\n';
  $('lineNumbers').textContent = s;
}

async function saveActiveFile() {
  if (!state.activeFile) return;
  await api('/api/fs/write', {
    method: 'POST',
    body: JSON.stringify({ project: state.project, path: state.activeFile, content: $('codeEditor').value }),
  });
  state.fileDirty = false;
  $('saveFileBtn').classList.add('hidden');
  $('activeFileLabel').textContent = state.activeFile;
}

let bgWatchTimer = null;
let bgLastLogLen = -1;
let sessionsPollTimer = null;

function stopBgWatch() {
  if (bgWatchTimer) {
    clearInterval(bgWatchTimer);
    bgWatchTimer = null;
  }
  bgLastLogLen = -1;
  state.bgRunning = false;
  const old = $('bgWorkingBanner');
  if (old) old.remove();
}

function renderBgWorkingBanner(statusMsg) {
  const existing = $('bgWorkingBanner');
  const label = statusMsg || 'Trabalhando em segundo plano no servidor...';
  if (existing) {
    const txt = existing.querySelector('.bg-working-text');
    if (txt) txt.textContent = label;
    return;
  }
  const banner = document.createElement('div');
  banner.className = 'bg-working-banner';
  banner.id = 'bgWorkingBanner';
  banner.innerHTML = `<span class="session-running-dot"></span><div><div class="bg-working-text"></div><div class="bg-working-sub">Executando no servidor · você pode fechar a aba e voltar depois</div></div>`;
  banner.querySelector('.bg-working-text').textContent = label;
  $('chatMessages').appendChild(banner);
  scrollChat();
}

function startBgWatch(sessionId, initialLogLen, initialStatus) {
  stopBgWatch();
  state.bgRunning = true;
  bgLastLogLen = initialLogLen;
  $('sendBtn').classList.add('hidden');
  $('stopBtn').classList.remove('hidden');
  $('statusText').textContent = initialStatus || 'Trabalhando em segundo plano...';
  renderBgWorkingBanner(initialStatus);

  bgWatchTimer = setInterval(async () => {
    if (state.sessionId !== sessionId || state.running) {
      stopBgWatch();
      return;
    }
    try {
      const data = await api(`/api/sessions/${sessionId}`);
      if (!data.session) return;
      const log = data.session.uiLog || [];
      updateContextPill(data.session.promptTokens || 0);
      if (log.length !== bgLastLogLen) {
        bgLastLogLen = log.length;
        renderSessionLog(log);
        loadTree();
      }
      if (data.running) {
        const msg = data.runStatus || 'Trabalhando em segundo plano...';
        $('statusText').textContent = msg;
        renderBgWorkingBanner(msg);
      } else {
        stopBgWatch();
        $('sendBtn').classList.remove('hidden');
        $('stopBtn').classList.add('hidden');
        $('statusText').textContent = 'Pronto';
        loadSessions();
        loadTree();
      }
    } catch { }
  }, 2000);
}

async function loadSessions() {
  const data = await api('/api/sessions');
  const list = $('sessionsList');
  list.innerHTML = '';
  let anyRunning = false;
  for (const s of data.sessions || []) {
    const isWorking = Boolean(s.running) || (state.running && state.streamingSessionId === s.id);
    if (isWorking) anyRunning = true;
    const item = document.createElement('div');
    item.className = 'session-item' + (s.id === state.sessionId ? ' active' : '') + (isWorking ? ' running' : '');
    if (isWorking) item.title = s.runStatus || 'Trabalhando em segundo plano...';
    const title = document.createElement('span');
    title.className = 'session-title';
    title.textContent = s.title || s.id;
    title.onclick = () => selectSession(s.id);
    const del = document.createElement('button');
    del.className = 'session-del';
    del.textContent = '×';
    del.onclick = async (e) => {
      e.stopPropagation();
      await api(`/api/sessions/${s.id}`, { method: 'DELETE' });
      if (state.sessionId === s.id) {
        stopBgWatch();
        state.sessionId = null;
        renderSessionLog([]);
      }
      loadSessions();
    };
    if (isWorking) {
      const dot = document.createElement('span');
      dot.className = 'session-running-dot';
      dot.title = s.runStatus || 'Trabalhando...';
      item.append(dot, title, del);
    } else {
      item.append(title, del);
    }
    list.appendChild(item);
  }
  if (anyRunning && !sessionsPollTimer) {
    sessionsPollTimer = setInterval(() => loadSessions(), 3500);
  } else if (!anyRunning && sessionsPollTimer) {
    clearInterval(sessionsPollTimer);
    sessionsPollTimer = null;
  }
  if (!state.sessionId && data.sessions?.length) {
    selectSession(data.sessions[0].id);
  }
}

async function createSession() {
  stopBgWatch();
  const data = await api('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ project: state.project, title: 'Nova sessão' }),
  });
  state.sessionId = data.session.id;
  renderSessionLog([]);
  updateContextPill(0);
  if (!state.running) {
    $('sendBtn').classList.remove('hidden');
    $('stopBtn').classList.add('hidden');
    $('statusText').textContent = 'Pronto';
  }
  await loadSessions();
}

async function selectSession(id) {
  stopBgWatch();
  const data = await api(`/api/sessions/${id}`);
  if (!data.session) return;
  state.sessionId = id;
  if (data.session.project) {
    state.project = data.session.project;
    $('projectSelect').value = state.project;
    loadTree();
  }
  updateContextPill(data.session.promptTokens || 0);
  const log = data.session.uiLog || [];
  renderSessionLog(log);
  if (data.running && !(state.running && state.streamingSessionId === id)) {
    startBgWatch(id, log.length, data.runStatus);
  } else if (!state.running) {
    $('sendBtn').classList.remove('hidden');
    $('stopBtn').classList.add('hidden');
    $('statusText').textContent = 'Pronto';
  }
  loadSessions();
}

function updateContextPill(tokens) {
  const k = Math.round(state.contextLimit / 1000);
  const pct = Math.min(100, Math.round((tokens / state.contextLimit) * 100));
  $('ctxText').textContent = `${tokens.toLocaleString('pt-BR')} / ${k}k`;
  $('ctxFill').style.width = `${pct}%`;
  $('ctxFill').style.background = pct > 80 ? 'var(--warn)' : 'var(--accent)';
}

function scrollChat() {
  const el = $('chatMessages');
  el.scrollTop = el.scrollHeight;
}

function appendToolCard(name, args, output = null, durationMs = null) {
  const card = document.createElement('div');
  card.className = 'tool-card';
  const head = document.createElement('div');
  head.className = 'tool-head';

  const isRunning = output === null;
  const isErr = !isRunning && /^Tool error|\[exit [1-9]/.test(output);
  const statusSpan = document.createElement('span');
  statusSpan.className = 'tool-status ' + (isRunning ? 'run' : isErr ? 'err' : 'ok');
  statusSpan.textContent = isRunning ? '◌' : isErr ? '✕' : '✓';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'tool-name';
  nameSpan.textContent = name;

  const fullArgs = summarizeToolArgs(name, args);
  const argsSpan = document.createElement('span');
  argsSpan.className = 'tool-args';
  argsSpan.textContent = fullArgs;
  argsSpan.title = fullArgs;
  head.title = `${name}: ${fullArgs}`;

  const durSpan = document.createElement('span');
  durSpan.className = 'tool-dur';
  durSpan.textContent = isRunning ? '...' : formatDuration(durationMs);

  head.append(statusSpan, nameSpan, argsSpan, durSpan);

  const pre = document.createElement('pre');
  pre.className = 'tool-out hidden';
  pre.textContent = output ?? 'Executando...';
  head.onclick = () => pre.classList.toggle('hidden');

  card.append(head, pre);
  $('chatMessages').appendChild(card);
  return { pre, durEl: durSpan, statusEl: statusSpan };
}

function appendActivitySummary(act) {
  if (!act) return;
  const div = document.createElement('div');
  div.className = 'activity-summary';
  div.textContent = `⏱ ${formatDuration(act.totalMs)} total · LLM ${formatDuration(act.llmMs)} · Tools ${formatDuration(act.toolsMs)} · ${act.steps} passo(s)`;
  $('chatMessages').appendChild(div);
}

function buildUserBubbleContent(div, text, images) {
  if (Array.isArray(images) && images.length) {
    const grid = document.createElement('div');
    grid.className = 'msg-images';
    for (const img of images) {
      if (!img?.dataUrl) continue;
      const a = document.createElement('a');
      a.href = img.dataUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.title = img.name || 'Abrir imagem';
      const el = document.createElement('img');
      el.className = 'msg-image';
      el.src = img.dataUrl;
      el.alt = img.name || 'Imagem anexada';
      a.appendChild(el);
      grid.appendChild(a);
    }
    div.appendChild(grid);
  }
  if (text) {
    const p = document.createElement('div');
    p.className = 'msg-user-text';
    p.textContent = text;
    div.appendChild(p);
  }
}

function renderPendingImages() {
  const wrap = $('composerAttachments');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!state.pendingImages.length) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  state.pendingImages.forEach((img, idx) => {
    const item = document.createElement('div');
    item.className = 'attach-thumb';
    item.title = img.name || `Imagem ${idx + 1}`;
    const el = document.createElement('img');
    el.src = img.dataUrl;
    el.alt = img.name || 'Prévia';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'attach-remove';
    rm.textContent = '×';
    rm.title = 'Remover imagem';
    rm.onclick = () => {
      state.pendingImages.splice(idx, 1);
      renderPendingImages();
    };
    item.append(el, rm);
    wrap.appendChild(item);
  });
}

function readImageFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Falha ao ler imagem'));
    reader.onload = () => {
      const rawUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => resolve(rawUrl);
      img.onload = () => {
        const MAX_DIM = 1600;
        let { width, height } = img;
        if (width <= MAX_DIM && height <= MAX_DIM && rawUrl.length <= 2 * 1024 * 1024) {
          return resolve(rawUrl);
        }
        const scale = Math.min(1, MAX_DIM / Math.max(width, height));
        const w = Math.max(1, Math.round(width * scale));
        const h = Math.max(1, Math.round(height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const mime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
        resolve(canvas.toDataURL(mime, 0.9));
      };
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}

async function addChatImages(fileList) {
  const files = Array.from(fileList || []).filter((f) => /^image\/(png|jpeg|jpg|webp|gif)$/i.test(f.type));
  if (!files.length) return;
  for (const file of files) {
    if (state.pendingImages.length >= 6) break;
    try {
      const dataUrl = await readImageFileAsDataUrl(file);
      state.pendingImages.push({ name: file.name || `imagem-${state.pendingImages.length + 1}.png`, dataUrl });
    } catch {}
  }
  renderPendingImages();
}

function renderSessionLog(log) {
  const box = $('chatMessages');
  box.innerHTML = '';
  if (!log.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `
      <div class="empty-logo">✦</div>
      <h2>BlackInk Studio</h2>
      <p>Motor local em streaming direto · <code class="model-name-label">${escapeHtml(state.modelName || 'carregando...')}</code></p>
      <div class="quick-prompts">
        <button class="chip" data-prompt="Crie um site moderno de sorveteria em HTML/CSS/JS puro e suba um servidor HTTP local na porta 4125 com 0.0.0.0.">Site sorveteria + Preview</button>
        <button class="chip" data-prompt="Crie um clone 3D simples estilo Minecraft em um único arquivo HTML com Three.js e suba na porta 4126.">Clone Minecraft 3D</button>
        <button class="chip" data-prompt="Liste os arquivos do projeto atual e explique a estrutura.">Explorar projeto</button>
      </div>`;
    box.appendChild(empty);
    bindQuickChips();
    return;
  }
  for (const item of log) {
    if (item.type === 'user') {
      const div = document.createElement('div');
      div.className = 'msg msg-user';
      buildUserBubbleContent(div, item.text, item.images);
      box.appendChild(div);
    } else if (item.type === 'system') {
      const div = document.createElement('div');
      div.className = 'msg msg-system';
      div.textContent = item.text;
      box.appendChild(div);
    } else if (item.type === 'tool') {
      appendToolCard(item.name, item.args, item.output || '', item.durationMs ?? null);
    } else if (item.type === 'activity') {
      appendActivitySummary(item);
    } else if (item.type === 'assistant') {
      if (!item.reasoning && !(item.text || '').trim()) continue;
      const div = document.createElement('div');
      div.className = 'msg msg-assistant';
      if (item.reasoning) {
        div.innerHTML += `<details class="thinking-box"><summary>✦ Pensamento</summary><div class="thinking-body">${escapeHtml(item.reasoning)}</div></details>`;
      }
      if ((item.text || '').trim()) {
        const md = document.createElement('div');
        md.className = 'md-body';
        md.innerHTML = renderMarkdown(item.text);
        div.appendChild(md);
      }
      box.appendChild(div);
    }
  }
  scrollChat();
}

async function sendPrompt(text) {
  const prompt = text.trim();
  const attachedImages = state.pendingImages.slice();
  if ((!prompt && !attachedImages.length) || state.running || state.bgRunning) return;
  if (!state.sessionId) await createSession();
  stopBgWatch();

  state.pendingImages = [];
  renderPendingImages();

  const empty = $('chatMessages').querySelector('.empty-state');
  if (empty) empty.remove();

  const userDiv = document.createElement('div');
  userDiv.className = 'msg msg-user';
  buildUserBubbleContent(userDiv, prompt, attachedImages);
  $('chatMessages').appendChild(userDiv);
  scrollChat();

  state.running = true;
  state.streamingSessionId = state.sessionId;
  $('sendBtn').classList.add('hidden');
  $('stopBtn').classList.remove('hidden');
  $('statusText').textContent = 'Conectando...';
  loadSessions();
  const taskT0 = performance.now();
  const taskTimer = setInterval(() => {
    $('taskTimePill').textContent = `⏱ ${((performance.now() - taskT0) / 1000).toFixed(1)}s`;
  }, 100);

  let currentMsg = null;
  let thinkingBody = null;
  let thinkingSummary = null;
  let mdBody = null;
  let rawReasoning = '';
  let rawContent = '';
  let dirtyRender = false;
  let rafScheduled = false;
  let prepToolEl = null;
  const toolNodes = new Map();

  function scheduleRender() {
    dirtyRender = true;
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      if (!dirtyRender) return;
      dirtyRender = false;
      if (thinkingBody && rawReasoning) thinkingBody.textContent = rawReasoning;
      if (mdBody && rawContent) mdBody.innerHTML = renderMarkdown(rawContent);
      scrollChat();
    });
  }

  try {
    const resp = await fetch(`/api/sessions/${state.sessionId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, images: attachedImages, project: state.project, reasoning_effort: state.effort }),
    });

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = 'message';
        let dataStr = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) ev = line.slice(7).trim();
          else if (line.startsWith('data: ')) dataStr += line.slice(6);
        }
        if (!dataStr) continue;
        let data;
        try { data = JSON.parse(dataStr); } catch { continue; }

        if (ev === 'project_changed') {
          state.project = data.project;
          loadProjects().then(loadTree);
        } else if (ev === 'turn_start') {
          if (currentMsg && !rawReasoning.trim() && !rawContent.trim()) currentMsg.remove();
          rawReasoning = '';
          rawContent = '';
          currentMsg = document.createElement('div');
          currentMsg.className = 'msg msg-assistant hidden';
          const details = document.createElement('details');
          details.className = 'thinking-box hidden';
          thinkingSummary = document.createElement('summary');
          thinkingSummary.textContent = '✦ Pensando...';
          thinkingBody = document.createElement('div');
          thinkingBody.className = 'thinking-body';
          details.append(thinkingSummary, thinkingBody);
          mdBody = document.createElement('div');
          mdBody.className = 'md-body';
          currentMsg.append(details, mdBody);
          $('chatMessages').appendChild(currentMsg);
          scrollChat();
        } else if (ev === 'delta') {
          const liveTps = (data.approxTokens / Math.max(0.1, data.elapsedMs / 1000)).toFixed(1);
          $('tpsPill').textContent = `${liveTps} tps`;
          if (data.type === 'tool_progress') {
            const kb = data.argChars ? `${(data.argChars / 1024).toFixed(1)} KB` : '';
            const hint = data.target ? ` ${data.target}` : '';
            $('statusText').textContent = `Preparando ${data.name}${hint}${kb ? ` · ${kb}` : ''} (~${liveTps} tok/s)`;
            if (!prepToolEl) {
              prepToolEl = document.createElement('div');
              prepToolEl.className = 'tool-card tool-prep';
              prepToolEl.innerHTML = `<span class="session-running-dot"></span><span class="tool-name"></span><span class="tool-arg"></span><span class="tool-dur"></span>`;
              $('chatMessages').appendChild(prepToolEl);
              scrollChat();
            }
            prepToolEl.querySelector('.tool-name').textContent = `Preparando ${data.name}`;
            prepToolEl.querySelector('.tool-arg').textContent = data.target || '';
            prepToolEl.querySelector('.tool-dur').textContent = `${kb ? `${kb} · ` : ''}${liveTps} tok/s`;
          } else {
            currentMsg.classList.remove('hidden');
            if (data.type === 'reasoning') {
              thinkingBody.parentElement.classList.remove('hidden');
              rawReasoning += data.text;
              thinkingSummary.textContent = `✦ Pensando (${(data.elapsedMs / 1000).toFixed(1)}s)`;
            } else if (data.type === 'content') {
              rawContent += data.text;
            }
            $('statusText').textContent = `Gerando ~${liveTps} tok/s`;
            scheduleRender();
          }
        } else if (ev === 'turn_metrics') {
          if (prepToolEl) { prepToolEl.remove(); prepToolEl = null; }
          if (currentMsg && !rawReasoning.trim() && !rawContent.trim()) currentMsg.remove();
          $('tpsPill').textContent = `${data.tps} tps`;
          $('ttftPill').textContent = `TTFT ${data.ttftMs}ms`;
          updateContextPill(data.promptTokens || 0);
        } else if (ev === 'tool_start') {
          if (prepToolEl) { prepToolEl.remove(); prepToolEl = null; }
          $('statusText').textContent = `Executando ${data.name}...`;
          const nodes = appendToolCard(data.name, data.args, null);
          toolNodes.set(data.id, nodes);
          scrollChat();
        } else if (ev === 'tool_result') {
          const nodes = toolNodes.get(data.id);
          if (nodes) {
            const out = data.output || '(sem saída)';
            const isErr = /^Tool error|\[exit [1-9]/.test(out);
            nodes.pre.textContent = out;
            nodes.durEl.textContent = formatDuration(data.durationMs);
            nodes.statusEl.className = 'tool-status ' + (isErr ? 'err' : 'ok');
            nodes.statusEl.textContent = isErr ? '✕' : '✓';
          }
          if (['write_file', 'edit_file', 'run_command'].includes(data.name)) {
            loadTree();
            scanPorts();
            if ((data.name === 'write_file' || data.name === 'edit_file') && !state.fileDirty) {
              const targetPath = state.activeFile;
              if (targetPath) openFile(targetPath);
            }
          }
        } else if (ev === 'status') {
          $('statusText').textContent = data.text;
        } else if (ev === 'error') {
          const err = document.createElement('div');
          err.className = 'msg msg-error';
          err.textContent = `Erro: ${data.message}`;
          $('chatMessages').appendChild(err);
        } else if (ev === 'done') {
          if (data.activity) {
            $('taskTimePill').textContent = `⏱ ${formatDuration(data.activity.totalMs)}`;
            $('taskTimePill').title = `LLM: ${formatDuration(data.activity.llmMs)} | Tools: ${formatDuration(data.activity.toolsMs)} | ${data.activity.steps} passo(s)`;
            appendActivitySummary(data.activity);
            scrollChat();
          }
          loadSessions();
        }
      }
    }
  } catch (err) {
    const errDiv = document.createElement('div');
    errDiv.className = 'msg msg-error';
    errDiv.textContent = `Falha na conexão: ${err.message}`;
    $('chatMessages').appendChild(errDiv);
  } finally {
    clearInterval(taskTimer);
    state.running = false;
    state.streamingSessionId = null;
    $('sendBtn').classList.remove('hidden');
    $('stopBtn').classList.add('hidden');
    $('statusText').textContent = 'Pronto';
    loadSessions();
  }
}

function switchTab(name) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
}

async function scanPorts() {
  const data = await api('/api/ports');
  const sel = $('portsSelect');
  const prev = sel.value;
  sel.innerHTML = '';
  const ports = data.ports || [];
  if (!ports.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'Sem portas web';
    sel.appendChild(opt);
    $('stopPortBtn').classList.add('hidden');
    return;
  }
  for (const p of ports) {
    const opt = document.createElement('option');
    opt.value = String(p);
    opt.textContent = `:${p}`;
    sel.appendChild(opt);
  }
  if (prev && ports.includes(Number(prev))) sel.value = prev;
  $('stopPortBtn').classList.remove('hidden');
}

$('stopPortBtn').onclick = async () => {
  const port = Number($('portsSelect').value);
  if (!port) return;
  const ok = await uiConfirm('Encerrar servidor', `Deseja encerrar o servidor rodando na porta :${port}?`, 'Encerrar', true);
  if (!ok) return;
  await api('/api/ports/kill', { method: 'POST', body: JSON.stringify({ port }) });
  $('previewFrame').src = 'about:blank';
  $('previewExternalLink').href = '#';
  await scanPorts();
};

function loadPreview() {
  const port = $('portsSelect').value;
  if (!port) return;
  let path = $('previewPathInput').value.trim() || '/';
  if (!path.startsWith('/')) path = '/' + path;
  const url = `/preview/${port}${path}`;
  $('previewFrame').src = url;
  $('previewExternalLink').href = url;
}

function bindQuickChips() {
  document.querySelectorAll('.chip').forEach((c) => {
    c.onclick = () => sendPrompt(c.dataset.prompt);
  });
}

// Copy code button delegation
$('chatMessages').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy]');
  if (!btn) return;
  const code = btn.parentElement.querySelector('code')?.textContent || '';
  navigator.clipboard?.writeText(code);
  btn.textContent = 'Copiado!';
  setTimeout(() => { btn.textContent = 'Copiar'; }, 1200);
});

// Sidebar toggle & split resizer
$('toggleSidebarBtn').onclick = () => $('sidebar').classList.toggle('collapsed');

const resizer = $('resizer');
resizer.onmousedown = (e) => {
  e.preventDefault();
  resizer.classList.add('dragging');
  const rightPane = $('rightPane');
  const onMove = (ev) => {
    const w = Math.max(280, Math.min(window.innerWidth - 360, window.innerWidth - ev.clientX));
    rightPane.style.flex = 'none';
    rightPane.style.width = `${w}px`;
  };
  const onUp = () => {
    resizer.classList.remove('dragging');
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
};

// Event bindings
$('projectSelect').onchange = (e) => {
  state.project = e.target.value;
  loadTree();
};

$('newProjectBtn').onclick = async () => {
  const name = await uiPrompt('Nova pasta de projeto', 'Informe o nome da pasta dentro do workspace:', 'meu-projeto');
  if (!name || !name.trim()) return;
  const res = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name }) });
  if (res.project) {
    state.project = res.project;
    await loadProjects();
    loadTree();
  }
};

document.querySelectorAll('.seg-btn').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.seg-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    state.effort = b.dataset.effort;
  };
});

$('newSessionBtn').onclick = createSession;
$('refreshTreeBtn').onclick = loadTree;

let pendingUploadDir = '.';
function triggerUpload(dir = '.') {
  pendingUploadDir = dir || '.';
  $('fileUploadInput').value = '';
  $('fileUploadInput').click();
}

async function uploadFileList(fileList, dir = '.') {
  const arr = Array.from(fileList || []);
  if (!arr.length) return;
  $('statusText').textContent = `Enviando ${arr.length} arquivo(s)...`;
  const files = [];
  for (const f of arr) {
    const buf = await f.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    files.push({ name: f.name, contentBase64: btoa(bin) });
  }
  const res = await api('/api/fs/upload', {
    method: 'POST',
    body: JSON.stringify({ project: state.project, dir, files }),
  });
  $('statusText').textContent = 'Pronto';
  if (res.error) {
    await uiAlert('Erro no upload', res.error);
    return;
  }
  await loadProjects();
  await loadTree();
}

$('uploadFilesBtn').onclick = () => triggerUpload('.');
$('fileUploadInput').onchange = (e) => uploadFileList(e.target.files, pendingUploadDir);

const treeBox = $('fileTree');
treeBox.ondragover = (e) => { e.preventDefault(); treeBox.classList.add('drag-over'); };
treeBox.ondragleave = () => treeBox.classList.remove('drag-over');
treeBox.ondrop = (e) => {
  e.preventDefault();
  treeBox.classList.remove('drag-over');
  if (e.dataTransfer?.files?.length) uploadFileList(e.dataTransfer.files, '.');
};

$('compactBtn').onclick = async () => {
  if (!state.sessionId || state.running) return;
  $('statusText').textContent = 'Compactando...';
  const data = await api(`/api/sessions/${state.sessionId}/compact`, { method: 'POST' });
  if (data.session) {
    updateContextPill(data.session.promptTokens || 0);
    renderSessionLog(data.session.uiLog || []);
  }
  $('statusText').textContent = 'Pronto';
};

$('stopBtn').onclick = async () => {
  if (!state.sessionId) return;
  $('stopBtn').disabled = true;
  $('statusText').textContent = 'Parando...';
  try {
    await api(`/api/sessions/${state.sessionId}/stop`, { method: 'POST' });
  } finally {
    setTimeout(() => { $('stopBtn').disabled = false; }, 600);
  }
};

$('composerForm').onsubmit = (e) => {
  e.preventDefault();
  const v = $('promptInput').value;
  $('promptInput').value = '';
  sendPrompt(v);
};

$('promptInput').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('composerForm').requestSubmit();
  }
};

$('attachImageBtn').onclick = () => $('chatImageInput').click();
$('chatImageInput').onchange = async (e) => {
  await addChatImages(e.target.files);
  e.target.value = '';
  $('promptInput').focus();
};

$('promptInput').addEventListener('paste', async (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;
  const imgFiles = [];
  for (const item of items) {
    if (item.type && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) imgFiles.push(f);
    }
  }
  if (imgFiles.length) {
    e.preventDefault();
    await addChatImages(imgFiles);
  }
});

const composerFormEl = $('composerForm');
composerFormEl.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
    composerFormEl.classList.add('drag-over');
  }
});
composerFormEl.addEventListener('dragleave', () => {
  composerFormEl.classList.remove('drag-over');
});
composerFormEl.addEventListener('drop', async (e) => {
  composerFormEl.classList.remove('drag-over');
  const files = e.dataTransfer?.files;
  if (files && files.length) {
    const hasImg = Array.from(files).some((f) => f.type.startsWith('image/'));
    if (hasImg) {
      e.preventDefault();
      await addChatImages(files);
    }
  }
});

document.querySelectorAll('.tab-btn').forEach((b) => {
  b.onclick = () => {
    switchTab(b.dataset.tab);
    if (b.dataset.tab === 'preview') scanPorts();
    if (b.dataset.tab === 'terminal') ensureTerminalConnected();
  };
});

$('codeEditor').oninput = () => {
  updateLineNumbers();
  syncEditorHighlight();
  if (state.activeFile && !state.fileDirty) {
    state.fileDirty = true;
    $('activeFileLabel').textContent = `${state.activeFile} *`;
    $('saveFileBtn').classList.remove('hidden');
  }
};
$('codeEditor').onscroll = () => {
  $('lineNumbers').scrollTop = $('codeEditor').scrollTop;
  $('codeHighlight').scrollTop = $('codeEditor').scrollTop;
  $('codeHighlight').scrollLeft = $('codeEditor').scrollLeft;
};
$('codeEditor').onkeydown = (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveActiveFile();
  }
};
$('saveFileBtn').onclick = saveActiveFile;

$('previewLoadBtn').onclick = loadPreview;
$('previewScanBtn').onclick = scanPorts;
$('portsSelect').onchange = loadPreview;

// Interactive OS PTY Terminal over WebSocket
const term = {
  ws: null,
  rawText: '',
};

const ANSI_COLORS = {
  30: '#4b5563', 31: '#f05a72', 32: '#3dd6a3', 33: '#f0b23a',
  34: '#6384ff', 35: '#c586c0', 36: '#4fc1ff', 37: '#e6ebf5',
  90: '#6b7280', 91: '#ff7b92', 92: '#5fe6b8', 93: '#ffd166',
  94: '#829eff', 95: '#e0a6db', 96: '#7dd3fc', 97: '#ffffff',
};

function renderAnsiToHtml(raw) {
  let cleaned = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC titles
    .replace(/\x1b\[\?2004[hl]/g, '') // bracketed paste mode
    .replace(/\r\n/g, '\n');

  // Handle \r (carriage return overwrite on current line) and \b (backspace)
  const lines = [];
  let cur = '';
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '\n') { lines.push(cur); cur = ''; }
    else if (ch === '\r') { cur = ''; }
    else if (ch === '\b') { cur = cur.slice(0, -1); }
    else cur += ch;
  }
  lines.push(cur);
  const text = lines.slice(-250).join('\n');

  const re = /\x1b\[([0-9;?]*)([A-Za-z])/g;
  let html = '';
  let last = 0;
  let color = null;
  let bold = false;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      const seg = escapeHtml(text.slice(last, m.index));
      if (color || bold) {
        html += `<span style="${color ? `color:${color};` : ''}${bold ? 'font-weight:700;' : ''}">${seg}</span>`;
      } else {
        html += seg;
      }
    }
    if (m[2] === 'm') {
      const codes = (m[1] || '0').split(';').map(Number);
      for (const c of codes) {
        if (c === 0) { color = null; bold = false; }
        else if (c === 1) bold = true;
        else if (c === 22) bold = false;
        else if (c === 39) color = null;
        else if (ANSI_COLORS[c]) color = ANSI_COLORS[c];
      }
    }
    last = re.lastIndex;
  }
  if (last < text.length) {
    const seg = escapeHtml(text.slice(last));
    html += (color || bold)
      ? `<span style="${color ? `color:${color};` : ''}${bold ? 'font-weight:700;' : ''}">${seg}</span>`
      : seg;
  }
  return html;
}

function appendTermData(chunk) {
  if (chunk.includes('\x1b[2J') || chunk.includes('\x1b[H\x1b[2J')) {
    term.rawText = chunk.split(/\x1b\[2J/).pop() || '';
  } else {
    term.rawText += chunk;
    if (term.rawText.length > 80000) term.rawText = term.rawText.slice(-60000);
  }
  const scr = $('termScreen');
  scr.innerHTML = renderAnsiToHtml(term.rawText) + '<span class="term-cursor"></span>';
  scr.scrollTop = scr.scrollHeight;
}

function sendTermInput(data) {
  if (term.ws && term.ws.readyState === WebSocket.OPEN) {
    term.ws.send(JSON.stringify({ type: 'input', data }));
  }
}

function connectTerminal(force = false) {
  if (term.ws && term.ws.readyState === WebSocket.OPEN && !force) return;
  if (term.ws) { try { term.ws.close(); } catch {} }
  term.rawText = '';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${window.location.host}/ws/terminal?project=${encodeURIComponent(state.project)}`);
  term.ws = ws;
  $('termStatus').textContent = `Conectando (${state.project === '.' ? 'workspace' : state.project})...`;

  ws.onopen = () => {
    $('termStatus').textContent = `bash • ${state.project === '.' ? 'workspace' : state.project}`;
    $('termScreen').focus();
  };
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'output') appendTermData(msg.data);
      else if (msg.type === 'exit') $('termStatus').textContent = 'Shell encerrado (clique em Reiniciar)';
    } catch {}
  };
  ws.onclose = () => {
    if (term.ws === ws) $('termStatus').textContent = 'Desconectado (clique em Reiniciar)';
  };
}

function ensureTerminalConnected() {
  connectTerminal(false);
  setTimeout(() => $('termScreen').focus(), 40);
}

$('termRestartBtn').onclick = () => connectTerminal(true);

$('termScreen').onkeydown = (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return; // let paste event handle it
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
    const sel = window.getSelection()?.toString();
    if (sel) return; // allow copying selected text
    e.preventDefault();
    sendTermInput('\x03');
    return;
  }
  e.preventDefault();
  if (e.ctrlKey && e.key.length === 1) {
    const code = e.key.toUpperCase().charCodeAt(0) - 64;
    if (code >= 1 && code <= 26) {
      sendTermInput(String.fromCharCode(code));
      return;
    }
  }
  const keyMap = {
    Enter: '\r',
    Backspace: '\x7f',
    Tab: '\t',
    Escape: '\x1b',
    ArrowUp: '\x1b[A',
    ArrowDown: '\x1b[B',
    ArrowRight: '\x1b[C',
    ArrowLeft: '\x1b[D',
    Home: '\x1b[H',
    End: '\x1b[F',
    Delete: '\x1b[3~',
  };
  if (keyMap[e.key]) {
    sendTermInput(keyMap[e.key]);
  } else if (e.key.length === 1 && !e.metaKey) {
    sendTermInput(e.key);
  }
};

$('termScreen').onpaste = (e) => {
  e.preventDefault();
  const txt = e.clipboardData?.getData('text') || '';
  if (txt) sendTermInput(txt);
};

// Telegram Bot sidebar widget & config modal
let tgStatus = null;

function renderTelegramWidget(st) {
  tgStatus = st;
  const dot = $('tgDot');
  const label = $('tgBotLabel');
  const sub = $('tgSubLabel');
  const toggleBtn = $('tgToggleBtn');
  const pairBtn = $('tgPairBtn');

  dot.className = 'tg-dot';
  if (!st || !st.hasToken) {
    label.textContent = 'Não configurado';
    sub.textContent = 'Cole o token do @BotFather';
    toggleBtn.textContent = 'Configurar';
    pairBtn.classList.add('hidden');
    return;
  }

  const botName = st.botUsername ? `@${st.botUsername}` : 'Bot configurado';
  label.textContent = botName;
  pairBtn.classList.remove('hidden');

  if (st.lastError && st.enabled) {
    dot.classList.add('err');
    sub.textContent = `Erro: ${st.lastError.slice(0, 60)}`;
    toggleBtn.textContent = 'Pausar';
  } else if (st.pairingActive && st.enabled) {
    dot.classList.add('pairing');
    sub.textContent = 'Envie /start no bot agora...';
    toggleBtn.textContent = 'Pausar';
  } else if (st.enabled && st.connected) {
    dot.classList.add('on');
    const n = (st.allowedChatIds || []).length;
    sub.textContent = n ? `Online · ${n} chat(s) autorizado(s)` : 'Online · envie /start p/ parear';
    toggleBtn.textContent = 'Pausar';
  } else if (st.enabled) {
    dot.classList.add('pairing');
    sub.textContent = 'Conectando ao Telegram...';
    toggleBtn.textContent = 'Pausar';
  } else {
    sub.textContent = 'Pausado';
    toggleBtn.textContent = 'Ligar';
  }
}

async function refreshTelegramStatus() {
  try {
    const st = await api('/api/telegram/status');
    renderTelegramWidget(st);
  } catch { }
}

function openTelegramModal() {
  $('tgTokenInput').value = '';
  $('tgTokenInput').placeholder = tgStatus?.hasToken
    ? '(token salvo — deixe vazio para manter)'
    : '123456789:AAH...';
  $('tgChatsInput').value = (tgStatus?.allowedChatIds || []).join(', ');
  $('tgEnabledCheck').checked = tgStatus?.hasToken ? Boolean(tgStatus.enabled) : true;
  $('tgModalFeedback').classList.add('hidden');
  $('tgModalBackdrop').classList.remove('hidden');
}

function closeTelegramModal() {
  $('tgModalBackdrop').classList.add('hidden');
}

async function saveTelegramModal(startPairing = false) {
  const fb = $('tgModalFeedback');
  fb.className = 'tg-modal-feedback';
  fb.textContent = 'Salvando e validando...';
  fb.classList.remove('hidden');

  const payload = {
    allowedChatIds: $('tgChatsInput').value,
    enabled: startPairing ? true : $('tgEnabledCheck').checked,
    startPairing,
  };
  const tok = $('tgTokenInput').value.trim();
  if (tok) payload.botToken = tok;

  const res = await api('/api/telegram/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (res.status) renderTelegramWidget(res.status);
  if (!res.ok) {
    fb.classList.add('err');
    fb.textContent = res.error || 'Falha ao salvar configuração.';
    return;
  }
  fb.textContent = startPairing
    ? `✓ Conectado (@${res.status?.botUsername || 'bot'})! Envie /start no Telegram nos próximos 2 min para parear.`
    : `✓ Salvo! Bot ${res.status?.enabled ? 'ativado' : 'pausado'} (@${res.status?.botUsername || 'configurado'}).`;
  setTimeout(() => refreshTelegramStatus(), 800);
}

$('tgConfigBtn').onclick = openTelegramModal;
$('tgModalCancel').onclick = closeTelegramModal;
$('tgModalBackdrop').onclick = (e) => {
  if (e.target === $('tgModalBackdrop')) closeTelegramModal();
};
$('tgModalSave').onclick = () => saveTelegramModal(false);
$('tgModalPairBtn').onclick = () => saveTelegramModal(true);

$('tgToggleBtn').onclick = async () => {
  if (!tgStatus || !tgStatus.hasToken) {
    openTelegramModal();
    return;
  }
  const res = await api('/api/telegram/config', {
    method: 'POST',
    body: JSON.stringify({ enabled: !tgStatus.enabled }),
  });
  if (res.status) renderTelegramWidget(res.status);
  setTimeout(() => refreshTelegramStatus(), 800);
};

$('tgPairBtn').onclick = async () => {
  const res = await api('/api/telegram/config', {
    method: 'POST',
    body: JSON.stringify({ enabled: true, startPairing: true }),
  });
  if (res.status) renderTelegramWidget(res.status);
};

// Task Scheduler sidebar widget & modal
let schedListData = [];
let editingSchedId = null;

function formatSchedMeta(t) {
  if (t.running || t.lastStatus === 'running') return 'Executando agora...';
  if (t.lastStatus === 'error' && t.lastError) return `Erro: ${t.lastError.slice(0, 32)}`;
  if (!t.enabled) return 'Pausado';
  if (t.nextRunAt) {
    const d = new Date(t.nextRunAt);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hhmm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return `Hoje ${hhmm}`;
    const ddmm = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
    return `${ddmm} ${hhmm}`;
  }
  if (t.scheduleType === 'daily') return `Diário ${t.timeOfDay || '09:00'}`;
  if (t.scheduleType === 'interval') return `A cada ${t.intervalMinutes || 60} min`;
  return 'Concluído';
}

function renderSchedules(list) {
  schedListData = Array.isArray(list) ? list : [];
  const box = $('schedList');
  box.innerHTML = '';
  if (!schedListData.length) {
    const empty = document.createElement('div');
    empty.className = 'sched-empty';
    empty.textContent = 'Nenhuma tarefa agendada';
    box.appendChild(empty);
    return;
  }

  for (const t of schedListData) {
    const row = document.createElement('div');
    row.className = `sched-item${t.enabled ? '' : ' paused'}`;
    row.title = t.lastSessionId
      ? `${t.name}\nClique para abrir a última execução`
      : `${t.name}\nClique para editar`;

    const dot = document.createElement('span');
    dot.className = 'sched-dot';
    if (t.running || t.lastStatus === 'running') dot.classList.add('running');
    else if (t.lastStatus === 'error') dot.classList.add('err');
    else if (t.enabled) dot.classList.add('on');

    const info = document.createElement('div');
    info.className = 'sched-info';
    const nameEl = document.createElement('div');
    nameEl.className = 'sched-name';
    nameEl.textContent = t.name || 'Tarefa';
    const metaEl = document.createElement('div');
    metaEl.className = 'sched-meta';
    metaEl.textContent = formatSchedMeta(t);
    info.appendChild(nameEl);
    info.appendChild(metaEl);

    const actions = document.createElement('div');
    actions.className = 'sched-actions';

    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'sched-act-btn';
    runBtn.title = 'Executar agora';
    runBtn.textContent = '▶';
    runBtn.onclick = async (e) => {
      e.stopPropagation();
      const res = await api(`/api/schedules/${t.id}/run`, { method: 'POST' });
      if (res.schedules) renderSchedules(res.schedules);
      setTimeout(() => { loadSessions(); loadSchedules(); }, 700);
    };

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'sched-act-btn';
    toggleBtn.title = t.enabled ? 'Pausar agendamento' : 'Ativar agendamento';
    toggleBtn.textContent = t.enabled ? '⏸' : '↻';
    toggleBtn.onclick = async (e) => {
      e.stopPropagation();
      const res = await api(`/api/schedules/${t.id}/toggle`, { method: 'POST' });
      if (res.schedules) renderSchedules(res.schedules);
    };

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'sched-act-btn';
    editBtn.title = 'Editar';
    editBtn.textContent = '✎';
    editBtn.onclick = (e) => {
      e.stopPropagation();
      openSchedModal(t);
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'sched-act-btn del';
    delBtn.title = 'Excluir';
    delBtn.textContent = '×';
    delBtn.onclick = async (e) => {
      e.stopPropagation();
      const ok = await uiConfirm('Excluir agendamento', `Remover a tarefa "${t.name}"?`, 'Excluir', true);
      if (!ok) return;
      const res = await api(`/api/schedules/${t.id}`, { method: 'DELETE' });
      if (res.schedules) renderSchedules(res.schedules);
    };

    actions.append(runBtn, toggleBtn, editBtn, delBtn);
    row.append(dot, info, actions);

    row.onclick = () => {
      if (t.lastSessionId) openSession(t.lastSessionId);
      else openSchedModal(t);
    };
    box.appendChild(row);
  }
}

async function loadSchedules() {
  try {
    const data = await api('/api/schedules');
    renderSchedules(data.schedules || []);
  } catch { }
}

function syncSchedProjectOptions(selected = '.') {
  const sel = $('schedProjectSelect');
  const projOpts = Array.from($('projectSelect').options).map((o) => o.value);
  sel.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = '.';
  autoOpt.textContent = 'Novo projeto automático';
  sel.appendChild(autoOpt);
  for (const p of projOpts) {
    if (!p || p === '.') continue;
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = p;
    sel.appendChild(opt);
  }
  sel.value = projOpts.includes(selected) ? selected : '.';
}

function syncSchedTypeFields() {
  const type = $('schedTypeSelect').value;
  $('schedDailyField').classList.toggle('hidden', type !== 'daily');
  $('schedIntervalField').classList.toggle('hidden', type !== 'interval');
  $('schedOnceField').classList.toggle('hidden', type !== 'once');
}

function toLocalDateTimeInput(iso) {
  const d = iso ? new Date(iso) : new Date(Date.now() + 10 * 60 * 1000);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openSchedModal(task = null) {
  editingSchedId = task?.id || null;
  $('schedModalTitle').textContent = editingSchedId ? 'Editar Agendamento' : 'Novo Agendamento';
  $('schedNameInput').value = task?.name || '';
  $('schedTypeSelect').value = task?.scheduleType || 'daily';
  $('schedTimeInput').value = task?.timeOfDay || '09:00';
  $('schedIntervalInput').value = String(task?.intervalMinutes || 60);
  $('schedRunAtInput').value = toLocalDateTimeInput(task?.runAt);
  $('schedEffortSelect').value = task?.effort || state.effort || 'medium';
  $('schedPromptInput').value = task?.prompt || '';
  $('schedEnabledCheck').checked = task ? Boolean(task.enabled) : true;
  $('schedNotifyTgCheck').checked = task ? Boolean(task.notifyTelegram) : true;
  syncSchedProjectOptions(task?.project || state.project || '.');
  syncSchedTypeFields();
  $('schedModalFeedback').classList.add('hidden');
  $('schedModalBackdrop').classList.remove('hidden');
  setTimeout(() => $('schedNameInput').focus(), 40);
}

function closeSchedModal() {
  $('schedModalBackdrop').classList.add('hidden');
  editingSchedId = null;
}

async function saveSchedModal() {
  const fb = $('schedModalFeedback');
  const prompt = $('schedPromptInput').value.trim();
  const name = $('schedNameInput').value.trim() || prompt.slice(0, 48);
  const scheduleType = $('schedTypeSelect').value;

  if (!prompt) {
    fb.className = 'tg-modal-feedback err';
    fb.textContent = 'Informe a instrução (prompt) que o agente deve executar.';
    fb.classList.remove('hidden');
    return;
  }

  let runAt = null;
  if (scheduleType === 'once') {
    const raw = $('schedRunAtInput').value;
    if (!raw) {
      fb.className = 'tg-modal-feedback err';
      fb.textContent = 'Escolha a data e hora para execução única.';
      fb.classList.remove('hidden');
      return;
    }
    runAt = new Date(raw).toISOString();
  }

  const payload = {
    id: editingSchedId || undefined,
    name,
    prompt,
    project: $('schedProjectSelect').value || '.',
    effort: $('schedEffortSelect').value || 'medium',
    scheduleType,
    timeOfDay: $('schedTimeInput').value || '09:00',
    intervalMinutes: Number($('schedIntervalInput').value) || 60,
    runAt,
    enabled: $('schedEnabledCheck').checked,
    notifyTelegram: $('schedNotifyTgCheck').checked,
  };

  const res = await api('/api/schedules', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    fb.className = 'tg-modal-feedback err';
    fb.textContent = res.error || 'Erro ao salvar agendamento.';
    fb.classList.remove('hidden');
    return;
  }
  if (res.schedules) renderSchedules(res.schedules);
  closeSchedModal();
}

$('newSchedBtn').onclick = () => openSchedModal(null);
$('schedTypeSelect').onchange = syncSchedTypeFields;
$('schedModalCancel').onclick = closeSchedModal;
$('schedModalSave').onclick = saveSchedModal;
$('schedModalBackdrop').onclick = (e) => {
  if (e.target === $('schedModalBackdrop')) closeSchedModal();
};

// Init
bindQuickChips();
refreshHealth();
refreshTelegramStatus();
loadSchedules();
loadProjects().then(loadTree);
loadSessions();
scanPorts();
setInterval(refreshHealth, 15000);
setInterval(refreshTelegramStatus, 15000);
setInterval(loadSchedules, 15000);
