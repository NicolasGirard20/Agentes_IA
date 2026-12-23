'use strict';

const http = require('http');
const { spawn } = require('child_process');

const PORT = Number(process.env.AGY_BRIDGE_PORT) || 3738;
const HOST = process.env.AGY_BRIDGE_HOST || '0.0.0.0';
const AGY_BIN = process.env.AGY_BIN || 'agy';
const DEFAULT_MODEL = process.env.LIGHT_MODEL || 'gemini-4-hydrogen-low';
const WORKSPACE_DIR = process.env.AGY_WORKSPACE_DIR || process.cwd();
const MAX_BODY_BYTES = 1024 * 1024;
const ASK_TIMEOUT_MS = 95000;

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        return reject(new Error('Body demasiado grande'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

function runAgy(args, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let finished = false;
    let child;

    try {
      child = spawn(AGY_BIN, args, {
        cwd: WORKSPACE_DIR,
        windowsHide: true
      });
    } catch (err) {
      return resolve({
        ok: false,
        exitCode: null,
        durationMs: Date.now() - start,
        stdout: '',
        stderr: err.message
      });
    }

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch {}
      resolve({
        ok: false,
        exitCode: null,
        durationMs: Date.now() - start,
        stdout: stdout.trim(),
        stderr: `${stderr}\nTimeout de ${Math.round(timeoutMs / 1000)}s alcanzado al ejecutar agy.`.trim()
      });
    }, timeoutMs);

    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', err => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: null,
        durationMs: Date.now() - start,
        stdout: stdout.trim(),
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
        durationMs: Date.now() - start,
        stdout: stdout.trim(),
        stderr: stderr.trim()
      });
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      bin: AGY_BIN,
      defaultModel: DEFAULT_MODEL
    });
  }

  if (req.method === 'GET' && url.pathname === '/models') {
    const result = await runAgy(['models'], 15000);
    return sendJson(res, result.ok ? 200 : 502, result);
  }

  if (req.method === 'POST' && url.pathname === '/ask') {
    try {
      const body = await readJsonBody(req);
      const prompt = String(body.prompt || '').trim();
      if (!prompt) {
        return sendJson(res, 400, { ok: false, error: 'El campo prompt es obligatorio' });
      }
      const model = String(body.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
      const args = [
        '--print', prompt,
        '--model', model,
        '--mode', 'plan',
        '--disable-slash-commands',
        '--print-timeout', '85s'
      ];
      const result = await runAgy(args, ASK_TIMEOUT_MS);
      return sendJson(res, 200, {
        ...result,
        model
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  return sendJson(res, 404, { ok: false, error: 'Ruta no encontrada' });
});

server.listen(PORT, HOST, () => {
  console.log(`agy-bridge escuchando en http://${HOST}:${PORT}`);
  console.log(`Binario: ${AGY_BIN} | Modelo por defecto: ${DEFAULT_MODEL}`);
});
