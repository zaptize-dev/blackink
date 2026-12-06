#!/usr/bin/env node
/**
 * Transparent OpenAI-compatible proxy on :8090 for external LLM backends (e.g. TabbyAPI / ExLlamaV3).
 * Provides:
 *   - GET /health         (ingine-compatible health check with active model & context length)
 *   - GET /metrics        (exact same Strata-style live monitoring dashboard from monitor_ui.h)
 *   - GET /api/metrics    (GPU/VRAM/CPU/RAM + live TPS/tokens/recent_requests telemetry)
 *   - POST /v1/chat/completions (streaming & non-streaming proxy with live token/TPS accounting
 *     and reasoning_effort -> enable_thinking translation for Qwen4)
 *   - All other /v1/* routes proxied transparently to UPSTREAM_URL.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const LISTEN_HOST = process.env.LLM_PROXY_HOST || '0.0.0.0';
const LISTEN_PORT = Number(process.env.LLM_PROXY_PORT || 8090);
const UPSTREAM_URL = (process.env.LLM_UPSTREAM_URL || 'http://127.0.0.1:8091').replace(/\/$/, '');
const DEFAULT_MODEL_ID = process.env.LLM_MODEL_ID || 'Qwen4-35B-A3B-EXL3-16GB';
const MAX_MODEL_LEN = Number(process.env.LLM_MAX_CONTEXT || 131072);

function loadMonitorHtml() {
  try {
    const hdr = fs.readFileSync(path.join(ROOT, 'native', 'src', 'serve', 'monitor_ui.h'), 'utf8');
    const m = hdr.match(/R"HTML\(([\s\S]*?)\)HTML"/);
    if (m) return m[1];
  } catch { }
  return '<!doctype html><html><body><h1>BlackInk Metrics</h1><pre>monitor_ui.h not found</pre></body></html>';
}
const MONITOR_HTML = loadMonitorHtml();

// Telemetry state
let detectedModelId = DEFAULT_MODEL_ID;
let upstreamReady = false;
let reqCounter = 0;
let requestsProcessing = 0;
let activePromptTokens = 0;
let activeOutputTokens = 0;
let activeLiveTps = 0;
let lastPrefillTps = 0;
let contextUsed = 0;
let promptTokensTotal = 0;
let promptSecondsTotal = 0;
let tokensPredictedTotal = 0;
let tokensPredictedSecondsTotal = 0;
let lastReasoningEffort = 'medium';
const recentRequests = [];

// System & GPU metrics sampler (cached every 1s)
let prevCpu = null;
let cachedSys = {
  gpu_available: false,
  gpu_name: 'Unknown GPU',
  gpu_util_pct: 0,
  mem_util_pct: 0,
  vram_used_gb: 0,
  vram_total_gb: 0,
  gpu_temp_c: 0,
  power_w: 0,
  power_limit_w: 0,
  pcie_gen: 0,
  pcie_width: 0,
  pcie_tx_mbs: 0,
  pcie_rx_mbs: 0,
  cpu_util_pct: 0,
  cpu_threads: os.cpus().length,
  ram_used_gb: 0,
  ram_total_gb: 0,
};

function readCpuPct() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
    const nums = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = nums[3] + (nums[4] || 0);
    const total = nums.reduce((a, b) => a + b, 0);
    if (!prevCpu) {
      prevCpu = { idle, total };
      return 0;
    }
    const dIdle = idle - prevCpu.idle;
    const dTotal = total - prevCpu.total;
    prevCpu = { idle, total };
    return dTotal > 0 ? Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100)) : 0;
  } catch {
    return 0;
  }
}

function readRamGb() {
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const get = (k) => {
      const m = txt.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'));
      return m ? Number(m[1]) : 0;
    };
    const totalKb = get('MemTotal');
    const availKb = get('MemAvailable');
    return {
      total: Number((totalKb / (1024 * 1024)).toFixed(2)),
      used: Number(((totalKb - availKb) / (1024 * 1024)).toFixed(2)),
    };
  } catch {
    return { total: 0, used: 0 };
  }
}

function pollSysMetrics() {
  const cpuPct = readCpuPct();
  const ram = readRamGb();
  cachedSys.cpu_util_pct = Number(cpuPct.toFixed(1));
  cachedSys.ram_used_gb = ram.used;
  cachedSys.ram_total_gb = ram.total;

  execFile(
    'nvidia-smi',
    [
      '--query-gpu=name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit,pcie.link.gen.current,pcie.link.width.current',
      '--format=csv,noheader,nounits',
    ],
    { timeout: 1500 },
    (err, stdout) => {
      if (err || !stdout) return;
      const parts = stdout.trim().split('\n')[0].split(',').map((s) => s.trim());
      if (parts.length < 10) return;
      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      cachedSys = {
        ...cachedSys,
        gpu_available: true,
        gpu_name: parts[0],
        gpu_util_pct: num(parts[1]),
        mem_util_pct: num(parts[2]),
        vram_used_gb: Number((num(parts[3]) / 1024).toFixed(2)),
        vram_total_gb: Number((num(parts[4]) / 1024).toFixed(2)),
        gpu_temp_c: num(parts[5]),
        power_w: Number(num(parts[6]).toFixed(1)),
        power_limit_w: Number(num(parts[7]).toFixed(1)),
        pcie_gen: num(parts[8]),
        pcie_width: num(parts[9]),
      };
    },
  );
}
pollSysMetrics();
setInterval(pollSysMetrics, 1000);

async function pollUpstreamModel() {
  try {
    // TabbyAPI exposes the actively loaded model at GET /v1/model (singular)
    const r = await fetch(`${UPSTREAM_URL}/v1/model`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) {
      const j = await r.json();
      if (j && j.id) {
        detectedModelId = String(j.id);
        upstreamReady = true;
        return;
      }
    }
    // Fallback for generic OpenAI-compatible servers
    const r2 = await fetch(`${UPSTREAM_URL}/v1/models`, { signal: AbortSignal.timeout(2000) });
    if (r2.ok) {
      const j2 = await r2.json();
      const list = Array.isArray(j2?.data) ? j2.data : [];
      const exact = list.find((m) => m?.id === DEFAULT_MODEL_ID);
      if (exact?.id) {
        detectedModelId = String(exact.id);
        upstreamReady = true;
        return;
      }
    }
    upstreamReady = false;
  } catch {
    upstreamReady = false;
  }
}
pollUpstreamModel();
setInterval(pollUpstreamModel, 3000);

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleChatCompletions(req, res) {
  const raw = await readRawBody(req);
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return sendJson(res, 400, { error: { message: 'Invalid JSON body' } });
  }

  // Normalize model id to the loaded TabbyAPI model
  payload.model = detectedModelId;

  // Map BlackInk Studio reasoning_effort ("0.0" / "medium" / "high") cleanly for Qwen4 / TabbyAPI
  let enableThinking = true;
  let thinkingBudget = 3072;
  if (payload.reasoning_effort !== undefined) {
    const eff = String(payload.reasoning_effort).toLowerCase();
    lastReasoningEffort = eff;
    if (eff === '0' || eff === '0.0' || eff === 'none' || eff === 'off' || eff === 'false') {
      enableThinking = false;
      thinkingBudget = 0;
    } else if (eff === 'high' || eff === 'deep' || eff === 'max') {
      enableThinking = true;
      thinkingBudget = 8192;
    } else {
      enableThinking = true;
      thinkingBudget = 3072;
    }
    payload.template_vars = { ...(payload.template_vars || {}), enable_thinking: enableThinking };
    delete payload.reasoning_effort;
  }
  if (enableThinking && thinkingBudget > 0) {
    payload.reasoning_budget_tokens = thinkingBudget;
    payload.reasoning_budget_message = '\nPlanning budget reached — stop thinking and immediately call the tool (e.g. write_file) or output the answer now.\n';
  }

  // Qwen4 EXL3 requires its official sampling profile (top_k=20, top_p=0.95, temp=0.6-0.7)
  // and breaks/loops on XML/JSON tool calls when frequency_penalty/presence_penalty are injected.
  delete payload.frequency_penalty;
  delete payload.presence_penalty;
  payload.temperature = enableThinking ? 0.6 : 0.7;
  payload.top_p = 0.95;
  payload.top_k = 20;
  payload.min_p = 0.0;

  // Request usage in streaming chunks when supported
  if (payload.stream) {
    payload.stream_options = { ...(payload.stream_options || {}), include_usage: true };
  }

  const reqId = `q4-${++reqCounter}`;
  const t0 = performance.now();
  let firstTokenAt = 0;
  let estPromptTokens = Math.max(1, Math.round(raw.length / 4));
  let outTokens = 0;
  let reportedPromptTokens = 0;
  let reportedOutTokens = 0;

  requestsProcessing += 1;
  activePromptTokens = estPromptTokens;
  activeOutputTokens = 0;
  activeLiveTps = 0;

  const abortCtrl = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) abortCtrl.abort();
  });

  let statusStr = 'ok';
  try {
    const upRes = await fetch(`${UPSTREAM_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: abortCtrl.signal,
    });

    const resHeaders = {
      'Content-Type': upRes.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache',
    };
    res.writeHead(upRes.status, resHeaders);

    if (!upRes.ok || !payload.stream || !upRes.body) {
      const txt = await upRes.text();
      if (upRes.ok) {
        try {
          const j = JSON.parse(txt);
          if (j?.usage?.prompt_tokens) reportedPromptTokens = j.usage.prompt_tokens;
          if (j?.usage?.completion_tokens) reportedOutTokens = j.usage.completion_tokens;
        } catch { }
      } else {
        statusStr = `http_${upRes.status}`;
      }
      res.end(txt);
      return;
    }

    const reader = upRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
      sseBuf += decoder.decode(value, { stream: true });
      const lines = sseBuf.split('\n');
      sseBuf = lines.pop() || '';
      for (const ln of lines) {
        const trimmed = ln.trim();
        if (!trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') continue;
        try {
          const obj = JSON.parse(dataStr);
          const delta = obj?.choices?.[0]?.delta;
          if (delta && (delta.content || delta.reasoning_content || delta.tool_calls)) {
            if (!firstTokenAt) firstTokenAt = performance.now();
            outTokens += 1;
            activeOutputTokens = outTokens;
            const genSec = Math.max(0.05, (performance.now() - firstTokenAt) / 1000);
            activeLiveTps = Number((outTokens / genSec).toFixed(1));
          }
          if (obj?.usage) {
            if (obj.usage.prompt_tokens) reportedPromptTokens = obj.usage.prompt_tokens;
            if (obj.usage.completion_tokens) reportedOutTokens = obj.usage.completion_tokens;
          }
        } catch { }
      }
    }
    res.end();
  } catch (err) {
    statusStr = abortCtrl.signal.aborted ? 'aborted' : 'error';
    if (!res.headersSent) {
      sendJson(res, 502, { error: { message: `Upstream LLM error: ${err.message}` } });
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    const tEnd = performance.now();
    const totalSec = Math.max(0.001, (tEnd - t0) / 1000);
    const ttftMs = firstTokenAt ? Math.round(firstTokenAt - t0) : Math.round(tEnd - t0);
    const prefillSec = Math.max(0.001, ttftMs / 1000);
    const decodeSec = firstTokenAt ? Math.max(0.01, (tEnd - firstTokenAt) / 1000) : totalSec;
    const finalPrompt = reportedPromptTokens || estPromptTokens;
    const finalOut = reportedOutTokens || outTokens;
    const decodeTps = Number((finalOut / decodeSec).toFixed(1));

    promptTokensTotal += finalPrompt;
    promptSecondsTotal += prefillSec;
    tokensPredictedTotal += finalOut;
    tokensPredictedSecondsTotal += decodeSec;
    lastPrefillTps = Number((finalPrompt / prefillSec).toFixed(1));
    contextUsed = finalPrompt + finalOut;

    recentRequests.unshift({
      timestamp_ms: Date.now(),
      id: reqId,
      status: statusStr,
      prompt_tokens: finalPrompt,
      reused_tokens: 0,
      output_tokens: finalOut,
      decode_tps: decodeTps,
      duration_s: Number(totalSec.toFixed(2)),
      ttft_ms: ttftMs,
      spec_rounds: 0,
      spec_accepted: 0,
    });
    if (recentRequests.length > 30) recentRequests.length = 30;

    requestsProcessing = Math.max(0, requestsProcessing - 1);
    if (requestsProcessing === 0) {
      activePromptTokens = 0;
      activeOutputTokens = 0;
      activeLiveTps = 0;
    }
  }
}

function proxyPassthrough(req, res) {
  const target = new URL(req.url || '/', UPSTREAM_URL);
  const proxyReq = http.request(
    {
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on('error', (err) => {
    if (!res.headersSent) sendJson(res, 502, { error: { message: err.message } });
  });
  req.pipe(proxyReq);
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const p = parsed.pathname;

  if (p === '/health' && req.method === 'GET') {
    if (!upstreamReady) await pollUpstreamModel();
    return sendJson(res, upstreamReady ? 200 : 503, {
      status: upstreamReady ? 'ok' : 'loading',
      model: detectedModelId,
      context: MAX_MODEL_LEN,
      backend: 'qwen4-exl3',
      waiting: 0,
      running: requestsProcessing > 0,
      max_queue: 4,
    });
  }

  if (p === '/metrics' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    return res.end(MONITOR_HTML);
  }

  if (p === '/api/metrics' && req.method === 'GET') {
    const promptTps = promptSecondsTotal > 1e-6 ? Number((promptTokensTotal / promptSecondsTotal).toFixed(1)) : 0;
    const predTps = tokensPredictedSecondsTotal > 1e-6 ? Number((tokensPredictedTotal / tokensPredictedSecondsTotal).toFixed(1)) : 0;
    return sendJson(res, 200, {
      model: {
        model_id: detectedModelId,
        max_model_len: MAX_MODEL_LEN,
        reasoning_effort: lastReasoningEffort,
        reasoning_source: 'request',
        state: !upstreamReady ? 'loading' : (requestsProcessing > 0 ? 'running' : 'idle'),
        requests_processing: requestsProcessing,
        requests_deferred: 0,
        active_prompt_tokens: activePromptTokens,
        active_output_tokens: activeOutputTokens,
        active_live_tps: activeLiveTps,
        last_prefill_tps: lastPrefillTps,
        context_used: contextUsed,
        prompt_tokens_total: promptTokensTotal,
        prompt_tokens_cached_total: 0,
        tokens_predicted_total: tokensPredictedTotal,
        prompt_tokens_seconds: promptTps,
        predicted_tokens_seconds: predTps,
        spec_decode_num_drafts_total: 0,
        spec_decode_num_accepted_tokens_total: 0,
        spec_accepted_per_pos: [],
        recent_requests: recentRequests,
      },
      system: cachedSys,
    });
  }

  if (p === '/v1/chat/completions' && req.method === 'POST') {
    return handleChatCompletions(req, res);
  }

  return proxyPassthrough(req, res);
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[llm-metrics-proxy] listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> ${UPSTREAM_URL} (model=${DEFAULT_MODEL_ID}, ctx=${MAX_MODEL_LEN})`);
});
