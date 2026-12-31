'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const COMPOSE_DIR = __dirname;
const BRIDGE_SCRIPT = path.join(COMPOSE_DIR, 'agy-bridge.js');
const BRIDGE_LOG = path.join(os.tmpdir(), 'agy-bridge.log');

function readEnvValue(key) {
  if (process.env[key]) return process.env[key].trim();
  const envPath = path.join(COMPOSE_DIR, '.env');
  if (!fs.existsSync(envPath)) return '';
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const k = trimmed.slice(0, eq).trim();
      if (k !== key) continue;
      let v = trimmed.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      return v;
    }
  } catch {
    return '';
  }
  return '';
}

function checkBridge(port) {
  return new Promise((resolve) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: '/health',
      timeout: 1500
    }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startBridgeDetached(bridgePort) {
  const outFd = fs.openSync(BRIDGE_LOG, 'a');
  let child;
  try {
    child = spawn(process.execPath, [BRIDGE_SCRIPT], {
      cwd: COMPOSE_DIR,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, outFd],
      env: {
        ...process.env,
        AGY_BRIDGE_PORT: String(bridgePort)
      }
    });
    child.unref();
  } finally {
    fs.closeSync(outFd);
  }

  for (let i = 0; i < 12; i += 1) {
    await sleep(250);
    if (await checkBridge(bridgePort)) {
      return { ok: true, pid: child.pid };
    }
  }
  return { ok: false, pid: child.pid };
}

function runDockerComposeUp(extraArgs) {
  const args = ['compose', 'up'];
  const hasDetach = extraArgs.includes('-d') || extraArgs.includes('--detach');
  const hasBuildFlag = extraArgs.includes('--build') || extraArgs.includes('--no-build');
  if (!hasDetach) args.push('-d');
  if (!hasBuildFlag) args.push('--build');
  args.push(...extraArgs);

  return new Promise((resolve) => {
    const child = spawn('docker', args, {
      cwd: COMPOSE_DIR,
      stdio: 'inherit',
      windowsHide: true
    });
    child.on('error', (err) => {
      console.error(`Error al ejecutar "docker ${args.join(' ')}": ${err.message}`);
      resolve(1);
    });
    child.on('close', (code) => {
      resolve(code === null ? 1 : code);
    });
  });
}

async function main() {
  const extraArgs = process.argv.slice(2);
  const code = await runDockerComposeUp(extraArgs);
  if (code !== 0) {
    process.exit(code);
  }

  const port = Number(readEnvValue('PORT')) || 3737;
  const bridgePort = Number(readEnvValue('AGY_BRIDGE_PORT')) || 3738;
  const alreadyRunning = await checkBridge(bridgePort);
  const relBridge = path.relative(process.cwd(), BRIDGE_SCRIPT).replace(/\\/g, '/');
  const bridgeCmd = relBridge && !relBridge.startsWith('..')
    ? `node ${relBridge}`
    : `node "${BRIDGE_SCRIPT}"`;

  let bridgeStatus = null;
  if (!alreadyRunning) {
    bridgeStatus = await startBridgeDetached(bridgePort);
  }

  console.log('');
  console.log('==============================================================');
  console.log(` monitor-tokens levantado en: http://localhost:${port}`);
  console.log(` Healthcheck:                 http://localhost:${port}/api/health`);
  console.log('--------------------------------------------------------------');
  if (alreadyRunning) {
    console.log(` Puente agy-bridge: YA ACTIVO en http://127.0.0.1:${bridgePort}`);
  } else if (bridgeStatus && bridgeStatus.ok) {
    const stopCmd = process.platform === 'win32'
      ? `taskkill /PID ${bridgeStatus.pid} /F`
      : `kill ${bridgeStatus.pid}`;
    console.log(` Puente agy-bridge: INICIADO en http://127.0.0.1:${bridgePort} (PID ${bridgeStatus.pid})`);
    console.log(` Log: ${BRIDGE_LOG}`);
    console.log(` Para detenerlo: ${stopCmd}`);
  } else {
    console.log(` Puente agy-bridge: no respondió en el puerto ${bridgePort}.`);
    console.log(` Revisá el log: ${BRIDGE_LOG}`);
    console.log(` O ejecutalo manualmente: ${bridgeCmd}`);
  }
  console.log('==============================================================');
  console.log('');
}

main();
