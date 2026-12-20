'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3737;
const HOST = process.env.HOST || '127.0.0.1';
const SIMULADOR_DIR = __dirname;
const WORKSPACE_DIR = path.resolve(__dirname, '..');
const BRAIN_DIR = process.env.AGY_BRAIN_DIR
  || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
const LIGHT_MODEL = 'gemini-4-hydrogen-low';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function cleanPromptText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<\/?USER_REQUEST>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSkillsFromToolCall(tc) {
  if (!tc || !tc.args) return [];
  const raw = JSON.stringify(tc.args).replace(/[\\/]+/g, '/');
  const found = new Set();
  const re = /(?:^|[^a-zA-Z0-9_.-])skills\/([a-zA-Z0-9_.-]+)(?:\/|["'\s]|$)/gi;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const name = m[1];
    if (name && name !== '.' && name !== '..') {
      found.add(name);
    }
  }
  return Array.from(found);
}

function parseTranscript(transcriptPath) {
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  let firstPrompt = '';
  let lastEventAt = '';
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let llmSteps = 0;
  let totalSteps = 0;
  const modelsSet = new Set();
  const toolCounts = Object.create(null);
  const toolsMap = Object.create(null);
  const skillsMap = Object.create(null);
  const steps = [];
  let pendingSkills = [];
  let pendingTools = [];

  function ensureMetric(map, name) {
    if (!map[name]) {
      map[name] = {
        name,
        calls: 0,
        stepsCount: 0,
        stepTokens: 0,
        allocatedTokens: 0,
        cacheTokens: 0,
        allocatedCacheTokens: 0,
        injectedTokensEst: 0
      };
    }
    return map[name];
  }

  for (const line of lines) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      // Ignora línea parcial si agy está escribiendo en este instante
      continue;
    }

    totalSteps += 1;
    if (ev.created_at) lastEventAt = ev.created_at;

    if (ev.type === 'USER_INPUT') {
      pendingSkills = [];
      pendingTools = [];
      const text = cleanPromptText(ev.content);
      if (!firstPrompt && text) firstPrompt = text;
      steps.push({
        stepIndex: ev.step_index ?? totalSteps - 1,
        type: 'USER_INPUT',
        createdAt: ev.created_at || '',
        model: null,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        cumulativeInput: inputTokens,
        cumulativeOutput: outputTokens,
        toolCalls: [],
        skills: [],
        preview: text.slice(0, 180)
      });
      continue;
    }

    if (ev.type === 'GENERIC' && typeof ev.content === 'string') {
      const est = Math.round(ev.content.length / 4);
      if (pendingSkills.length > 0) {
        const share = Math.round(est / pendingSkills.length);
        for (const sk of pendingSkills) {
          ensureMetric(skillsMap, sk).injectedTokensEst += share;
        }
      }
      if (pendingTools.length > 0) {
        const share = Math.round(est / pendingTools.length);
        for (const tl of pendingTools) {
          ensureMetric(toolsMap, tl).injectedTokensEst += share;
        }
      }
      continue;
    }

    if (ev.type === 'PLANNER_RESPONSE') {
      llmSteps += 1;
      const inTok = Number(ev.input_tokens) || 0;
      const cacheTok = Number(ev.cache_read_tokens) || 0;
      const outTok = Number(ev.output_tokens) || 0;
      inputTokens += inTok;
      cacheReadTokens += cacheTok;
      outputTokens += outTok;
      if (ev.model) modelsSet.add(ev.model);

      const stepSkillsSet = new Set();
      const stepToolsSet = new Set();
      const tools = Array.isArray(ev.tool_calls)
        ? ev.tool_calls.map(tc => {
            const name = tc && tc.name ? String(tc.name) : 'unknown';
            toolCounts[name] = (toolCounts[name] || 0) + 1;
            stepToolsSet.add(name);
            ensureMetric(toolsMap, name).calls += 1;
            for (const sk of extractSkillsFromToolCall(tc)) {
              stepSkillsSet.add(sk);
              ensureMetric(skillsMap, sk).calls += 1;
            }
            return name;
          })
        : [];

      const stepSkills = Array.from(stepSkillsSet);
      const skillTokShare = stepSkills.length > 0 ? (inTok + outTok) / stepSkills.length : 0;
      const skillCacheShare = stepSkills.length > 0 ? cacheTok / stepSkills.length : 0;
      for (const sk of stepSkills) {
        const entry = ensureMetric(skillsMap, sk);
        entry.stepsCount += 1;
        entry.stepTokens += inTok + outTok;
        entry.allocatedTokens += skillTokShare;
        entry.cacheTokens += cacheTok;
        entry.allocatedCacheTokens += skillCacheShare;
      }
      const stepTools = Array.from(stepToolsSet);
      const toolTokShare = stepTools.length > 0 ? (inTok + outTok) / stepTools.length : 0;
      const toolCacheShare = stepTools.length > 0 ? cacheTok / stepTools.length : 0;
      for (const tl of stepTools) {
        const entry = ensureMetric(toolsMap, tl);
        entry.stepsCount += 1;
        entry.stepTokens += inTok + outTok;
        entry.allocatedTokens += toolTokShare;
        entry.cacheTokens += cacheTok;
        entry.allocatedCacheTokens += toolCacheShare;
      }
      pendingSkills = stepSkills;
      pendingTools = stepTools;

      steps.push({
        stepIndex: ev.step_index ?? totalSteps - 1,
        type: 'PLANNER_RESPONSE',
        createdAt: ev.created_at || '',
        model: ev.model || 'unknown',
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        outputTokens: outTok,
        cumulativeInput: inputTokens,
        cumulativeOutput: outputTokens,
        toolCalls: tools,
        skills: stepSkills,
        preview: typeof ev.content === 'string' ? ev.content.slice(0, 140) : ''
      });
    }
  }

  const finalizeMetrics = (map) => Object.values(map)
    .map(m => ({
      ...m,
      allocatedTokens: Math.round(m.allocatedTokens),
      allocatedCacheTokens: Math.round(m.allocatedCacheTokens)
    }))
    .sort((a, b) => b.allocatedTokens - a.allocatedTokens);

  const skills = finalizeMetrics(skillsMap);
  const tools = finalizeMetrics(toolsMap);
  const totalTokens = inputTokens + outputTokens;
  const totalWithCacheTokens = inputTokens + cacheReadTokens + outputTokens;

  return {
    firstPrompt: firstPrompt || '(Sin prompt de usuario)',
    lastEventAt,
    models: Array.from(modelsSet),
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens,
    totalWithCacheTokens,
    llmSteps,
    totalSteps,
    toolCounts,
    tools,
    skills,
    steps
  };
}

function listSessions(limit = 200) {
  if (!fs.existsSync(BRAIN_DIR)) {
    return { sessions: [], totalAvailableSessions: 0 };
  }

  const entries = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
  const candidates = [];

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const id = ent.name;
    const transcriptPath = path.join(BRAIN_DIR, id, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcriptPath)) continue;
    try {
      const stat = fs.statSync(transcriptPath);
      candidates.push({ id, transcriptPath, stat });
    } catch {
      // Omitir sesiones ilegibles
    }
  }

  const totalAvailableSessions = candidates.length;
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const selected = limit > 0 ? candidates.slice(0, limit) : candidates;
  const sessions = [];

  for (const item of selected) {
    try {
      const parsed = parseTranscript(item.transcriptPath);
      sessions.push({
        id: item.id,
        updatedAt: parsed.lastEventAt || item.stat.mtime.toISOString(),
        mtimeMs: item.stat.mtimeMs,
        sizeBytes: item.stat.size,
        firstPrompt: parsed.firstPrompt.slice(0, 140),
        models: parsed.models,
        inputTokens: parsed.inputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        outputTokens: parsed.outputTokens,
        totalTokens: parsed.totalTokens,
        totalWithCacheTokens: parsed.totalWithCacheTokens,
        llmSteps: parsed.llmSteps,
        totalSteps: parsed.totalSteps,
        toolCounts: parsed.toolCounts,
        skills: parsed.skills
      });
    } catch {
      // Omitir sesiones ilegibles
    }
  }

  return { sessions, totalAvailableSessions };
}

function getSessionDetail(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  const transcriptPath = path.join(BRAIN_DIR, id, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath)) return null;
  const stat = fs.statSync(transcriptPath);
  const parsed = parseTranscript(transcriptPath);
  return {
    id,
    updatedAt: parsed.lastEventAt || stat.mtime.toISOString(),
    sizeBytes: stat.size,
    ...parsed
  };
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload demasiado grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function runAgyLight(promptText) {
  return new Promise((resolve) => {
    const start = Date.now();
    const args = ['--print', promptText, '--model', LIGHT_MODEL, '--mode', 'plan'];
    const child = spawn('agy', args, {
      cwd: WORKSPACE_DIR,
      windowsHide: true
    });

    let stdout = '';
    let stderr = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      child.kill();
      resolve({
        ok: false,
        model: LIGHT_MODEL,
        durationMs: Date.now() - start,
        stdout,
        stderr: stderr + '\nTimeout de 90s alcanzado al ejecutar agy.'
      });
    }, 90000);

    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', err => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        model: LIGHT_MODEL,
        durationMs: Date.now() - start,
        stdout,
        stderr: err.message
      });
    });
    child.on('close', code => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        exitCode: code,
        model: LIGHT_MODEL,
        durationMs: Date.now() - start,
        stdout: stdout.trim(),
        stderr: stderr.trim()
      });
    });
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function serveStatic(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/agy-tokens.html' : reqPath;
  const safePath = path.normalize(cleanPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(SIMULADOR_DIR, safePath);

  if (!fullPath.startsWith(SIMULADOR_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      brainDir: BRAIN_DIR,
      brainExists: fs.existsSync(BRAIN_DIR),
      lightModel: LIGHT_MODEL
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/sessions') {
    const rawLimit = (url.searchParams.get('limit') || '200').toLowerCase();
    const limit = rawLimit === 'all' || rawLimit === '0'
      ? 0
      : Math.min(1000, Math.max(5, Number(rawLimit) || 200));
    const { sessions, totalAvailableSessions } = listSessions(limit);
    return sendJson(res, 200, {
      brainDir: BRAIN_DIR,
      lightModel: LIGHT_MODEL,
      totalAvailableSessions,
      limit: limit === 0 ? 'all' : limit,
      sessions
    });
  }

  if (req.method === 'GET' && url.pathname.startsWith('/api/sessions/')) {
    const id = decodeURIComponent(url.pathname.slice('/api/sessions/'.length));
    const detail = getSessionDetail(id);
    if (!detail) {
      return sendJson(res, 404, { error: 'Sesión no encontrada' });
    }
    return sendJson(res, 200, detail);
  }

  if (req.method === 'POST' && url.pathname === '/api/ask') {
    try {
      const body = await readJsonBody(req);
      const userPrompt = String(body.prompt || '').trim();
      if (!userPrompt) {
        return sendJson(res, 400, { error: 'El campo prompt es obligatorio' });
      }

      let finalPrompt = userPrompt;
      if (body.sessionId) {
        const detail = getSessionDetail(String(body.sessionId));
        if (detail) {
          const topTools = Object.entries(detail.toolCounts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 6)
            .map(([k, v]) => `${k}:${v}`)
            .join(', ');
          finalPrompt = [
            `Responde breve en español sobre esta sesión agy (sin leer archivos extra salvo necesidad):`,
            `ID=${detail.id} | modelos=${detail.models.join(',') || 'n/a'} | pasos_llm=${detail.llmSteps}`,
            `tokens_input=${detail.inputTokens} | cache_read=${detail.cacheReadTokens} | tokens_output=${detail.outputTokens} | total_in_out=${detail.totalTokens} | total_con_cache=${detail.totalWithCacheTokens}`,
            `tools=[${topTools}]`,
            `primer_prompt="${detail.firstPrompt.slice(0, 140)}"`,
            `Pregunta: ${userPrompt}`
          ].join('\n');
        }
      }

      const result = await runAgyLight(finalPrompt);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  return serveStatic(url.pathname, res);
});

server.listen(PORT, HOST, () => {
  console.log(`Monitor agy tokens activo en http://${HOST}:${PORT}/agy-tokens.html`);
  console.log(`Leyendo sesiones reales desde: ${BRAIN_DIR}`);
  console.log(`Modelo liviano configurado: ${LIGHT_MODEL}`);
});
