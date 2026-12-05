import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const CONFIG_PATH = process.env.BLACKINK_TELEGRAM_CONFIG
  || path.join(os.homedir(), '.config', 'ingine', 'telegram.json');

const SENDABLE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const SENDABLE_VIDEO_EXTS = new Set(['.mp4']);
const SENDABLE_DOC_EXTS = new Set(['.pdf', '.svg', '.zip']);

function defaultConfig() {
  return {
    enabled: false,
    botToken: '',
    allowedChatIds: [],
    botUsername: '',
    activeSessionByChat: {},
    activeProjectByChat: {},
    effortByChat: {},
  };
}

function loadConfigSync() {
  const base = defaultConfig();
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          ...base,
          ...parsed,
          allowedChatIds: Array.isArray(parsed.allowedChatIds)
            ? parsed.allowedChatIds.map((x) => String(x).trim()).filter(Boolean)
            : [],
          activeSessionByChat: parsed.activeSessionByChat || {},
          activeProjectByChat: parsed.activeProjectByChat || {},
          effortByChat: parsed.effortByChat || {},
        };
      }
    }
  } catch { }
  return base;
}

async function saveConfig(cfg) {
  await fsp.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
  await fsp.writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { await fsp.chmod(CONFIG_PATH, 0o600); } catch { }
}

async function tgApi(token, method, payload = null, signal = undefined) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const opts = { method: payload ? 'POST' : 'GET', signal };
  if (payload) {
    if (payload instanceof FormData) {
      opts.body = payload;
    } else {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(payload);
    }
  }
  const resp = await fetch(url, opts);
  const data = await resp.json().catch(() => ({ ok: false, description: `HTTP ${resp.status}` }));
  if (!data.ok) {
    throw new Error(data.description || `Telegram API error (${resp.status})`);
  }
  return data.result;
}

function splitTelegramText(text, maxLen = 3900) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks = [];
  let rest = clean;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.4) cut = maxLen;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function collectRecentFiles(dir, sinceMs, maxFiles = 4) {
  const found = [];
  async function walk(cur, depth) {
    if (depth > 3 || found.length >= 20) return;
    let entries = [];
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === '_refs' || e.name === 'node_modules') continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        await walk(full, depth + 1);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!SENDABLE_IMAGE_EXTS.has(ext) && !SENDABLE_VIDEO_EXTS.has(ext) && !SENDABLE_DOC_EXTS.has(ext)) continue;
        try {
          const st = await fsp.stat(full);
          const maxBytes = SENDABLE_VIDEO_EXTS.has(ext) ? 45 * 1024 * 1024 : 15 * 1024 * 1024;
          if (st.mtimeMs >= sinceMs && st.size > 0 && st.size <= maxBytes) {
            found.push({ path: full, name: e.name, ext, mtimeMs: st.mtimeMs });
          }
        } catch { }
      }
    }
  }
  await walk(dir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles);
}

export function createTelegramBridge(deps) {
  const {
    workspaceRoot,
    defaultEffort,
    getProjectDir,
    listProjects,
    loadSession,
    saveSession,
    listSessions,
    createUniqueProjectForPrompt,
    runAgentTask,
    stopSessionRun,
    getSessionRun,
  } = deps;

  let cfg = loadConfigSync();
  let pollAbort = null;
  let polling = false;
  let connected = false;
  let lastError = null;
  let offset = 0;
  let pairingUntil = 0;

  async function sendText(chatId, text) {
    const parts = splitTelegramText(text);
    let lastMsg = null;
    for (const part of parts) {
      lastMsg = await tgApi(cfg.botToken, 'sendMessage', {
        chat_id: chatId,
        text: part,
        disable_web_page_preview: true,
      });
    }
    return lastMsg;
  }

  async function sendFile(chatId, fileInfo) {
    const buf = await fsp.readFile(fileInfo.path);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    const isPhoto = SENDABLE_IMAGE_EXTS.has(fileInfo.ext);
    const isVideo = SENDABLE_VIDEO_EXTS.has(fileInfo.ext);
    const field = isPhoto ? 'photo' : (isVideo ? 'video' : 'document');
    const method = isPhoto ? 'sendPhoto' : (isVideo ? 'sendVideo' : 'sendDocument');
    form.append(field, new Blob([buf]), fileInfo.name);
    form.append('caption', fileInfo.name);
    try {
      await tgApi(cfg.botToken, method, form);
    } catch {
      // Fallback to sendDocument if Telegram rejects media dimensions/ratio
      if (isPhoto || isVideo) {
        const docForm = new FormData();
        docForm.append('chat_id', String(chatId));
        docForm.append('document', new Blob([buf]), fileInfo.name);
        await tgApi(cfg.botToken, 'sendDocument', docForm).catch(() => {});
      }
    }
  }

  async function downloadTelegramPhoto(fileId) {
    const fileMeta = await tgApi(cfg.botToken, 'getFile', { file_id: fileId });
    const fileUrl = `https://api.telegram.org/file/bot${cfg.botToken}/${fileMeta.file_path}`;
    const resp = await fetch(fileUrl);
    if (!resp.ok) throw new Error(`Falha ao baixar imagem do Telegram (${resp.status})`);
    const arrBuf = await resp.arrayBuffer();
    const ext = path.extname(fileMeta.file_path || '.jpg').toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const b64 = Buffer.from(arrBuf).toString('base64');
    return {
      name: path.basename(fileMeta.file_path || `telegram-${Date.now()}.jpg`),
      dataUrl: `data:${mime};base64,${b64}`,
    };
  }

  async function getOrCreateSessionForChat(chatKey, promptHint = '') {
    const existingId = cfg.activeSessionByChat[chatKey];
    if (existingId) {
      const s = await loadSession(existingId);
      if (s) return s;
    }
    const id = crypto.randomUUID().slice(0, 8);
    let project = cfg.activeProjectByChat[chatKey] || '.';
    if (project === '.' && promptHint) {
      project = await createUniqueProjectForPrompt(promptHint);
      cfg.activeProjectByChat[chatKey] = project;
    }
    const session = {
      id,
      title: promptHint ? `[TG] ${promptHint.slice(0, 42)}` : '[TG] Nova sessão',
      project,
      messages: [],
      uiLog: [],
      promptTokens: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await saveSession(session);
    cfg.activeSessionByChat[chatKey] = id;
    await saveConfig(cfg);
    return session;
  }

  async function handleCommand(chatId, text) {
    const chatKey = String(chatId);
    const [rawCmd, ...restParts] = text.trim().split(/\s+/);
    const cmd = rawCmd.toLowerCase().split('@')[0];
    const arg = restParts.join(' ').trim();

    if (cmd === '/start' || cmd === '/help' || cmd === '/ajuda') {
      const proj = cfg.activeProjectByChat[chatKey] || '(automático)';
      await sendText(
        chatId,
        `✦ BlackInk Studio conectado!\n` +
        `Projeto atual: ${proj}\n\n` +
        `Envie qualquer pedido em texto ou foto (com legenda) para trabalhar no servidor.\n\n` +
        `Comandos:\n` +
        `/projetos — listar projetos\n` +
        `/projeto <nome> — selecionar ou criar projeto\n` +
        `/nova — iniciar nova sessão limpa\n` +
        `/sessoes — ver sessões recentes\n` +
        `/modo flash|padrao|deep — esforço de raciocínio\n` +
        `/status — ver estado atual\n` +
        `/parar — interromper tarefa em andamento`,
      );
      return true;
    }

    if (cmd === '/projetos') {
      const projs = await listProjects();
      const current = cfg.activeProjectByChat[chatKey] || '.';
      const lines = projs.length
        ? projs.map((p) => `${p === current ? '▸ ' : '• '}${p}`).join('\n')
        : '(nenhum projeto ainda)';
      await sendText(chatId, `Projetos no workspace:\n${lines}\n\nUse: /projeto <nome>`);
      return true;
    }

    if (cmd === '/projeto') {
      if (!arg) {
        await sendText(chatId, 'Uso: /projeto <nome-da-pasta>');
        return true;
      }
      const clean = arg.replace(/[^a-zA-Z0-9._-]/g, '-');
      await fsp.mkdir(path.join(workspaceRoot, clean), { recursive: true });
      cfg.activeProjectByChat[chatKey] = clean;
      delete cfg.activeSessionByChat[chatKey];
      await saveConfig(cfg);
      await sendText(chatId, `✓ Projeto ativo alterado para: ${clean}\n(Próxima mensagem abre uma sessão neste projeto.)`);
      return true;
    }

    if (cmd === '/nova') {
      delete cfg.activeSessionByChat[chatKey];
      await saveConfig(cfg);
      await sendText(chatId, '✓ Nova sessão preparada! Pode mandar seu próximo pedido.');
      return true;
    }

    if (cmd === '/sessoes') {
      const all = (await listSessions()).slice(0, 8);
      const curId = cfg.activeSessionByChat[chatKey];
      const lines = all.map((s) => {
        const mark = s.id === curId ? '▸ ' : '• ';
        const runTag = s.running ? ' 🟢' : '';
        return `${mark}${s.id} · ${s.project || '.'} · ${(s.title || '').slice(0, 32)}${runTag}`;
      });
      await sendText(chatId, lines.length ? `Sessões recentes:\n${lines.join('\n')}` : 'Nenhuma sessão ainda.');
      return true;
    }

    if (cmd === '/modo') {
      const map = { flash: '0.0', low: '0.0', padrao: 'medium', padrão: 'medium', medium: 'medium', deep: 'high', high: 'high' };
      const chosen = map[arg.toLowerCase()];
      if (!chosen) {
        await sendText(chatId, 'Uso: /modo flash | padrao | deep');
        return true;
      }
      cfg.effortByChat[chatKey] = chosen;
      await saveConfig(cfg);
      await sendText(chatId, `✓ Modo de raciocínio definido para: ${arg.toLowerCase()} (${chosen})`);
      return true;
    }

    if (cmd === '/parar') {
      const sid = cfg.activeSessionByChat[chatKey];
      if (sid && stopSessionRun(sid)) {
        await sendText(chatId, '■ Execução interrompida.');
      } else {
        await sendText(chatId, 'Nenhuma tarefa rodando nesta sessão.');
      }
      return true;
    }

    if (cmd === '/status') {
      const sid = cfg.activeSessionByChat[chatKey];
      const proj = cfg.activeProjectByChat[chatKey] || '(automático)';
      const eff = cfg.effortByChat[chatKey] || defaultEffort;
      const run = sid ? getSessionRun(sid) : null;
      await sendText(
        chatId,
        `Status BlackInk:\n` +
        `• Projeto: ${proj}\n` +
        `• Sessão: ${sid || '(nova)'}\n` +
        `• Modo: ${eff}\n` +
        `• Estado: ${run ? `🟢 ${run.status}` : 'Pronto'}`,
      );
      return true;
    }

    return false;
  }

  async function handleMessage(msg) {
    if (!msg || !msg.chat) return;
    const chatId = msg.chat.id;
    const chatKey = String(chatId);
    const text = String(msg.text || msg.caption || '').trim();
    const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;

    // Auto-pairing check
    const isAllowed = cfg.allowedChatIds.includes(chatKey);
    if (!isAllowed) {
      const pairingOpen = Date.now() < pairingUntil || cfg.allowedChatIds.length === 0;
      if (pairingOpen && text.toLowerCase().startsWith('/start')) {
        cfg.allowedChatIds.push(chatKey);
        pairingUntil = 0;
        await saveConfig(cfg);
        await sendText(
          chatId,
          `✓ Chat pareado com sucesso! (ID: ${chatKey})\nAgora somente você pode controlar o BlackInk Studio por este bot.`,
        );
        await handleCommand(chatId, '/help');
        return;
      }
      await sendText(
        chatId,
        `🔒 Acesso não autorizado (seu Chat ID: ${chatKey}).\nAdicione este ID na configuração do Telegram no BlackInk Studio ou clique em "Parear via /start".`,
      ).catch(() => {});
      return;
    }

    if (text.startsWith('/')) {
      const handled = await handleCommand(chatId, text);
      if (handled) return;
    }

    if (!text && !hasPhoto) return;

    const images = [];
    if (hasPhoto) {
      try {
        const best = msg.photo[msg.photo.length - 1];
        images.push(await downloadTelegramPhoto(best.file_id));
      } catch (err) {
        await sendText(chatId, `Erro ao baixar imagem: ${err.message}`);
        return;
      }
    }

    const session = await getOrCreateSessionForChat(chatKey, text || 'Imagem enviada pelo Telegram');
    if (getSessionRun(session.id)) {
      await sendText(chatId, '⏳ Esta sessão já está trabalhando. Aguarde terminar ou envie /parar.');
      return;
    }

    const statusMsg = await sendText(chatId, '🟢 Recebido! Iniciando no BlackInk...').catch(() => null);
    let lastStatusEdit = 0;
    const updateStatus = async (label) => {
      if (!statusMsg?.message_id) return;
      const now = Date.now();
      if (now - lastStatusEdit < 2200) return;
      lastStatusEdit = now;
      await tgApi(cfg.botToken, 'editMessageText', {
        chat_id: chatId,
        message_id: statusMsg.message_id,
        text: `🟢 ${label}`,
      }).catch(() => {});
    };

    const startedAtMs = Date.now() - 1000;
    const effort = cfg.effortByChat[chatKey] || defaultEffort;
    let finalAssistantText = '';

    try {
      const result = await runAgentTask({
        session,
        userPrompt: text,
        images,
        reasoningEffort: effort,
        onEvent: (ev, data) => {
          if (ev === 'turn_start') {
            updateStatus(`Pensando (passo ${(data.step || 0) + 1})...`);
          } else if (ev === 'tool_start') {
            updateStatus(`Executando ${data.name}...`);
          } else if (ev === 'status' && data.text) {
            updateStatus(data.text);
          }
        },
      });
      finalAssistantText = result.finalText || '';

      if (statusMsg?.message_id) {
        await tgApi(cfg.botToken, 'deleteMessage', {
          chat_id: chatId,
          message_id: statusMsg.message_id,
        }).catch(() => {});
      }

      const sec = result.activity ? `${(result.activity.totalMs / 1000).toFixed(1)}s` : '';
      const reply = finalAssistantText
        ? `${finalAssistantText}${sec ? `\n\n⏱ ${sec} · ${result.activity.steps} passo(s)` : ''}`
        : `✓ Concluído (${sec}).`;
      await sendText(chatId, reply);

      // Send any newly created images/PDFs/SVGs generated during this turn
      const projectDir = getProjectDir(session.project);
      const createdFiles = await collectRecentFiles(projectDir, startedAtMs, 4);
      for (const f of createdFiles) {
        await sendFile(chatId, f);
      }
    } catch (err) {
      await sendText(chatId, `❌ Erro: ${err.message}`).catch(() => {});
    }
  }

  async function pollLoop() {
    if (polling) return;
    polling = true;
    lastError = null;
    try {
      const me = await tgApi(cfg.botToken, 'getMe');
      cfg.botUsername = me.username || '';
      connected = true;
      await saveConfig(cfg);
      console.log(`Telegram bot connected: @${cfg.botUsername}`);
    } catch (err) {
      connected = false;
      lastError = err.message;
      polling = false;
      console.error('Telegram getMe failed:', err.message);
      return;
    }

    while (cfg.enabled && cfg.botToken) {
      pollAbort = new AbortController();
      try {
        const updates = await tgApi(
          cfg.botToken,
          `getUpdates?offset=${offset}&timeout=25&allowed_updates=${encodeURIComponent(JSON.stringify(['message']))}`,
          null,
          pollAbort.signal,
        );
        connected = true;
        lastError = null;
        for (const upd of updates || []) {
          offset = Math.max(offset, (upd.update_id || 0) + 1);
          if (upd.message) {
            // Run asynchronously so polling stays responsive for /parar or /status
            handleMessage(upd.message).catch((e) => console.error('Telegram handler error:', e.message));
          }
        }
      } catch (err) {
        if (!cfg.enabled || pollAbort.signal.aborted) break;
        lastError = err.message;
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
    connected = false;
    polling = false;
    pollAbort = null;
  }

  function start() {
    if (cfg.enabled && cfg.botToken) {
      pollLoop().catch(() => {});
    }
  }

  function stop() {
    if (pollAbort) {
      try { pollAbort.abort(); } catch { }
    }
    connected = false;
  }

  function getStatus() {
    return {
      enabled: Boolean(cfg.enabled),
      connected: Boolean(connected),
      hasToken: Boolean(cfg.botToken),
      botUsername: cfg.botUsername || '',
      allowedChatIds: cfg.allowedChatIds || [],
      pairingActive: Date.now() < pairingUntil,
      lastError,
      configPath: CONFIG_PATH,
    };
  }

  async function updateConfig(body) {
    const prevToken = cfg.botToken;
    const prevEnabled = cfg.enabled;

    if (typeof body.botToken === 'string' && body.botToken.trim()) {
      cfg.botToken = body.botToken.trim();
    }
    if (Array.isArray(body.allowedChatIds)) {
      cfg.allowedChatIds = body.allowedChatIds.map((x) => String(x).trim()).filter(Boolean);
    } else if (typeof body.allowedChatIds === 'string') {
      cfg.allowedChatIds = body.allowedChatIds
        .split(/[,\s]+/)
        .map((x) => x.trim())
        .filter(Boolean);
    }
    if (typeof body.enabled === 'boolean') {
      cfg.enabled = body.enabled;
    }
    if (body.startPairing) {
      pairingUntil = Date.now() + 120000;
    }

    if (cfg.botToken && (cfg.botToken !== prevToken || cfg.enabled)) {
      try {
        const me = await tgApi(cfg.botToken, 'getMe');
        cfg.botUsername = me.username || '';
        lastError = null;
      } catch (err) {
        lastError = err.message;
        await saveConfig(cfg);
        return { ok: false, error: `Token inválido: ${err.message}`, status: getStatus() };
      }
    }

    await saveConfig(cfg);

    if (!cfg.enabled || !cfg.botToken) {
      stop();
    } else if (cfg.botToken !== prevToken || !prevEnabled || !polling) {
      stop();
      setTimeout(() => start(), 150);
    }

    return { ok: true, status: getStatus() };
  }

  async function notifyPairedChats(text, projectDir = null, sinceMs = 0) {
    if (!cfg.enabled || !cfg.botToken || !cfg.allowedChatIds.length) return;
    const files = projectDir ? await collectRecentFiles(projectDir, sinceMs, 4) : [];
    for (const chatId of cfg.allowedChatIds) {
      await sendText(chatId, text).catch(() => {});
      for (const f of files) {
        await sendFile(chatId, f).catch(() => {});
      }
    }
  }

  return { start, stop, getStatus, updateConfig, notifyPairedChats };
}
