import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const SCHEDULES_PATH = process.env.BLACKINK_SCHEDULES_PATH
  || path.join(os.homedir(), '.config', 'ingine', 'schedules.json');

function loadSchedulesSync() {
  try {
    if (fs.existsSync(SCHEDULES_PATH)) {
      const data = JSON.parse(fs.readFileSync(SCHEDULES_PATH, 'utf8'));
      if (Array.isArray(data)) return data;
    }
  } catch { }
  return [];
}

async function saveSchedules(list) {
  await fsp.mkdir(path.dirname(SCHEDULES_PATH), { recursive: true });
  await fsp.writeFile(SCHEDULES_PATH, JSON.stringify(list, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function computeNextRunAt(task, fromMs = Date.now()) {
  if (!task.enabled) return null;
  const type = task.scheduleType || 'once';
  if (type === 'once') {
    if (!task.runAt) return null;
    const t = new Date(task.runAt).getTime();
    if (!Number.isFinite(t)) return null;
    return t > fromMs - 30000 ? t : null;
  }
  if (type === 'interval') {
    const mins = Math.max(1, Math.min(43200, Number(task.intervalMinutes) || 60));
    return fromMs + mins * 60 * 1000;
  }
  if (type === 'daily') {
    const m = String(task.timeOfDay || '09:00').match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const hh = Math.max(0, Math.min(23, Number(m[1])));
    const mm = Math.max(0, Math.min(59, Number(m[2])));
    const d = new Date(fromMs);
    d.setSeconds(0, 0);
    d.setHours(hh, mm, 0, 0);
    if (d.getTime() <= fromMs + 1000) {
      d.setDate(d.getDate() + 1);
    }
    return d.getTime();
  }
  return null;
}

export function createTaskScheduler(deps) {
  const {
    defaultEffort,
    getProjectDir,
    saveSession,
    createUniqueProjectForPrompt,
    runAgentTask,
    notifyTelegram,
  } = deps;

  let tasks = loadSchedulesSync().map((t) => ({
    ...t,
    lastStatus: t.lastStatus === 'running' ? 'idle' : (t.lastStatus || 'idle'),
    nextRunAt: t.enabled ? (t.nextRunAt && t.nextRunAt > Date.now() ? t.nextRunAt : computeNextRunAt(t)) : null,
  }));
  const runningIds = new Set();
  let timer = null;

  async function persist() {
    await saveSchedules(tasks).catch(() => {});
  }

  async function executeTask(task, trigger = 'schedule') {
    if (runningIds.has(task.id)) return { ok: false, error: 'Tarefa já está em execução.' };
    runningIds.add(task.id);
    task.lastStatus = 'running';
    task.lastError = null;
    task.lastRunAt = new Date().toISOString();
    if (trigger === 'schedule') {
      if (task.scheduleType === 'once') {
        task.enabled = false;
        task.nextRunAt = null;
      } else {
        task.nextRunAt = computeNextRunAt(task, Date.now() + 1500);
      }
    }
    await persist();

    const startedAtMs = Date.now() - 1000;
    const sid = crypto.randomUUID().slice(0, 8);
    let project = task.project || '.';
    if (project === '.' && task.prompt) {
      project = await createUniqueProjectForPrompt(task.name || task.prompt);
    }
    const session = {
      id: sid,
      title: `[⏰] ${(task.name || task.prompt || 'Tarefa').slice(0, 42)}`,
      project,
      messages: [],
      uiLog: [],
      promptTokens: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await saveSession(session);
    task.lastSessionId = sid;
    await persist();

    try {
      const res = await runAgentTask({
        session,
        userPrompt: task.prompt,
        images: [],
        reasoningEffort: task.effort || defaultEffort,
        onEvent: () => {},
      });
      task.lastStatus = 'ok';
      task.lastError = null;
      await persist();

      if (task.notifyTelegram && typeof notifyTelegram === 'function') {
        const sec = res.activity ? `${(res.activity.totalMs / 1000).toFixed(1)}s` : '';
        const header = `⏰ Agendamento concluído: ${task.name || 'Tarefa'}\nProjeto: ${session.project}${sec ? ` · ⏱ ${sec}` : ''}\n\n`;
        const body = res.finalText ? res.finalText : 'Tarefa executada com sucesso.';
        await notifyTelegram(header + body, getProjectDir(session.project), startedAtMs).catch(() => {});
      }
      return { ok: true, sessionId: sid };
    } catch (err) {
      task.lastStatus = 'error';
      task.lastError = err.message;
      await persist();
      if (task.notifyTelegram && typeof notifyTelegram === 'function') {
        await notifyTelegram(`❌ Erro no agendamento "${task.name || 'Tarefa'}": ${err.message}`, null, startedAtMs).catch(() => {});
      }
      return { ok: false, error: err.message };
    } finally {
      runningIds.delete(task.id);
    }
  }

  function tick() {
    const now = Date.now();
    for (const task of tasks) {
      if (!task.enabled || runningIds.has(task.id)) continue;
      if (task.nextRunAt && now >= task.nextRunAt) {
        executeTask(task, 'schedule').catch((e) => console.error('Scheduled task error:', e.message));
      }
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(tick, 15000);
    setTimeout(tick, 3000);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function list() {
    return tasks.map((t) => ({
      ...t,
      running: runningIds.has(t.id),
    }));
  }

  async function upsert(body) {
    const prompt = String(body.prompt || '').trim();
    if (!prompt) throw new Error('O prompt da tarefa é obrigatório.');
    const scheduleType = ['once', 'daily', 'interval'].includes(body.scheduleType) ? body.scheduleType : 'daily';
    const name = String(body.name || prompt.slice(0, 36)).trim();
    const project = String(body.project || '.').trim() || '.';
    const effort = String(body.effort || defaultEffort);
    const enabled = body.enabled !== false;
    const notifyTelegramFlag = body.notifyTelegram !== false;

    const existing = body.id ? tasks.find((t) => t.id === body.id) : null;
    const task = existing || {
      id: crypto.randomUUID().slice(0, 8),
      createdAt: new Date().toISOString(),
      lastRunAt: null,
      lastStatus: 'idle',
      lastSessionId: null,
      lastError: null,
    };

    task.name = name;
    task.prompt = prompt;
    task.project = project;
    task.effort = effort;
    task.scheduleType = scheduleType;
    task.runAt = scheduleType === 'once' ? String(body.runAt || '') : null;
    task.timeOfDay = scheduleType === 'daily' ? String(body.timeOfDay || '09:00') : null;
    task.intervalMinutes = scheduleType === 'interval' ? Math.max(1, Number(body.intervalMinutes) || 60) : null;
    task.enabled = enabled;
    task.notifyTelegram = notifyTelegramFlag;
    task.nextRunAt = enabled ? computeNextRunAt(task) : null;

    if (enabled && !task.nextRunAt) {
      throw new Error(
        scheduleType === 'once'
          ? 'Escolha uma data/hora futura válida para o agendamento.'
          : 'Horário de agendamento inválido.',
      );
    }

    if (!existing) tasks.unshift(task);
    await persist();
    return { ...task, running: runningIds.has(task.id) };
  }

  async function toggle(id) {
    const task = tasks.find((t) => t.id === id);
    if (!task) return null;
    task.enabled = !task.enabled;
    task.nextRunAt = task.enabled ? computeNextRunAt(task) : null;
    await persist();
    return { ...task, running: runningIds.has(task.id) };
  }

  async function remove(id) {
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    tasks.splice(idx, 1);
    await persist();
    return true;
  }

  function runNow(id) {
    const task = tasks.find((t) => t.id === id);
    if (!task) return { ok: false, error: 'Agendamento não encontrado.' };
    if (runningIds.has(task.id)) return { ok: false, error: 'Tarefa já está rodando.' };
    executeTask(task, 'manual').catch((e) => console.error('Manual scheduled run error:', e.message));
    return { ok: true, id: task.id };
  }

  return { start, stop, list, upsert, toggle, remove, runNow };
}
