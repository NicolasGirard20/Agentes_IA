'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3737;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const WORKSPACE_DIR = path.resolve(__dirname, '..');
const BRAIN_DIR = process.env.AGY_BRAIN_DIR
  || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
const LIGHT_MODEL = process.env.LIGHT_MODEL || 'gemini-4-hydrogen-low';
const AGY_BRIDGE_URL = String(process.env.AGY_BRIDGE_URL || '').trim().replace(/\/+$/, '');
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const CANDIDATES_CACHE_TTL_MS = 15 * 1000;

const summaryCache = new Map();
const candidatesCache = {
  all: [],
  fetchedAtMs: 0,
  inFlight: null
};
let modelsCache = {
  models: [],
  updatedAt: null,
  fetchedAtMs: 0,
  source: 'none',
  error: null,
  unavailable: false,
  inFlight: null
};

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

function unquoteArg(val) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string') return String(val);
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : String(parsed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function countTextLines(val) {
  const s = unquoteArg(val);
  if (!s) return 0;
  return s.split(/\r?\n/).length;
}

function getShortFilePath(normPath) {
  if (!normPath) return '';
  const parts = normPath.split('/').filter(Boolean);
  if (parts.length <= 2) return normPath;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function extractToolDetail(tc) {
  const name = tc && tc.name ? String(tc.name) : 'unknown';
  const args = tc && tc.args && typeof tc.args === 'object' ? tc.args : {};
  const rawPath = unquoteArg(args.Path || args.path || args.file_path || args.TargetFile || args.AbsolutePath || '');
  const normPath = rawPath ? String(rawPath).replace(/[\\/]+/g, '/') : '';
  const startLine = unquoteArg(args.StartLine ?? args.start_line ?? '');
  const endLine = unquoteArg(args.EndLine ?? args.end_line ?? '');
  const range = (startLine !== '' || endLine !== '') ? `${startLine}-${endLine}` : 'full';
  const lower = name.toLowerCase();
  const isRead = /read_file|view_file|grep_search|find_by_name|list_dir|search/.test(lower);
  const isWrite = /write_file|edit_file|replace_file|multi_replace/.test(lower);
  const isSubagent = /invoke_subagent|run_workflow|swarm/.test(lower);
  const detail = { name, path: normPath, range, isRead, isWrite, isSubagent };

  if (lower === 'run_command') {
    detail.command = unquoteArg(args.CommandLine || args.command || args.cmd || '');
    detail.toolSummary = unquoteArg(args.toolSummary || args.summary || '');
  } else if (lower === 'search_web') {
    detail.query = unquoteArg(args.query || args.Query || '');
    detail.domain = unquoteArg(args.domain || args.Domain || '');
  } else if (lower === 'edit_file' || lower === 'replace_file' || lower === 'multi_replace') {
    const tgt = unquoteArg(args.Target || '');
    const rep = unquoteArg(args.Replacement || '');
    if (tgt || rep) {
      detail.linesRemoved = tgt ? countTextLines(tgt) : 0;
      detail.linesAdded = rep ? countTextLines(rep) : 0;
    } else if (args.Edits !== undefined) {
      const editsVal = typeof args.Edits === 'string' ? (() => { try { return JSON.parse(args.Edits); } catch { return []; } })() : args.Edits;
      if (Array.isArray(editsVal)) {
        detail.linesRemoved = editsVal.reduce((sum, e) => sum + countTextLines(e && e.Target), 0);
        detail.linesAdded = editsVal.reduce((sum, e) => sum + countTextLines(e && e.Replacement), 0);
      }
    }
  } else if (lower === 'write_file') {
    const content = unquoteArg(args.Content || '');
    if (content) detail.linesAdded = countTextLines(content);
  } else {
    detail.genericLabel = normPath
      || unquoteArg(args.query || args.Query || args.Url || args.url || args.Role || args.ToolName || args.ServerName || '');
  }
  return detail;
}

function buildToolSummary(toolName, records) {
  if (!Array.isArray(records) || records.length === 0) return null;
  const lower = toolName.toLowerCase();

  if (lower === 'read_file' || lower === 'view_file') {
    const byFile = new Map();
    let totalRangeEntries = 0;
    for (const r of records) {
      const p = r.detail.path || '(sin ruta)';
      if (!byFile.has(p)) {
        byFile.set(p, {
          path: p,
          fileName: getShortFilePath(p) || p,
          count: 0,
          rangesMap: new Map(),
          allocatedTokens: 0,
          injectedTokensEst: 0
        });
      }
      const f = byFile.get(p);
      f.count += 1;
      const rng = r.detail.range && r.detail.range !== 'full' ? r.detail.range : 'completo';
      f.rangesMap.set(rng, (f.rangesMap.get(rng) || 0) + 1);
      f.allocatedTokens += r.allocatedTokens;
      f.injectedTokensEst += r.injectedTokensEst;
      totalRangeEntries += 1;
    }
    const items = Array.from(byFile.values())
      .map(f => ({
        path: f.path,
        fileName: f.fileName,
        count: f.count,
        ranges: Array.from(f.rangesMap.entries()).map(([range, count]) => ({ range, count })),
        allocatedTokens: Math.round(f.allocatedTokens),
        injectedTokensEst: Math.round(f.injectedTokensEst)
      }))
      .sort((a, b) => (b.count - a.count) || (b.allocatedTokens - a.allocatedTokens) || a.path.localeCompare(b.path));
    return {
      kind: 'files',
      mode: 'read',
      uniqueCount: items.length,
      totalCalls: totalRangeEntries,
      items
    };
  }

  if (/^(edit_file|write_file|replace_file|multi_replace)/i.test(lower)) {
    const byFile = new Map();
    for (const r of records) {
      const p = r.detail.path || '(sin ruta)';
      if (!byFile.has(p)) {
        byFile.set(p, {
          path: p,
          fileName: getShortFilePath(p) || p,
          count: 0,
          rangesMap: new Map(),
          linesAdded: 0,
          linesRemoved: 0,
          allocatedTokens: 0,
          injectedTokensEst: 0
        });
      }
      const f = byFile.get(p);
      f.count += 1;
      if (r.detail.range && r.detail.range !== 'full') {
        f.rangesMap.set(r.detail.range, (f.rangesMap.get(r.detail.range) || 0) + 1);
      }
      f.linesAdded += Number(r.detail.linesAdded) || 0;
      f.linesRemoved += Number(r.detail.linesRemoved) || 0;
      f.allocatedTokens += r.allocatedTokens;
      f.injectedTokensEst += r.injectedTokensEst;
    }
    const items = Array.from(byFile.values())
      .map(f => ({
        path: f.path,
        fileName: f.fileName,
        count: f.count,
        ranges: Array.from(f.rangesMap.entries()).map(([range, count]) => ({ range, count })),
        linesAdded: f.linesAdded,
        linesRemoved: f.linesRemoved,
        allocatedTokens: Math.round(f.allocatedTokens),
        injectedTokensEst: Math.round(f.injectedTokensEst)
      }))
      .sort((a, b) => (b.count - a.count) || (b.allocatedTokens - a.allocatedTokens) || a.path.localeCompare(b.path));
    return {
      kind: 'files',
      mode: lower === 'write_file' ? 'write' : 'edit',
      uniqueCount: items.length,
      totalCalls: records.length,
      items
    };
  }

  if (lower === 'run_command') {
    const items = records.map(r => ({
      stepIndex: r.stepIndex,
      command: r.detail.command || '(sin comando)',
      toolSummary: r.detail.toolSummary || '',
      allocatedTokens: Math.round(r.allocatedTokens),
      injectedTokensEst: Math.round(r.injectedTokensEst)
    }));
    const totalAllocated = items.reduce((s, x) => s + x.allocatedTokens, 0);
    const totalInjected = items.reduce((s, x) => s + x.injectedTokensEst, 0);
    return {
      kind: 'commands',
      totalCalls: items.length,
      totalAllocated,
      totalInjected,
      items
    };
  }

  if (lower === 'search_web') {
    const byQuery = new Map();
    for (const r of records) {
      const q = (r.detail.query || '').trim() || '(sin consulta)';
      const d = (r.detail.domain || '').trim();
      const key = `${q}||${d}`;
      if (!byQuery.has(key)) {
        byQuery.set(key, {
          query: q,
          domain: d,
          count: 0,
          steps: [],
          allocatedTokens: 0,
          injectedTokensEst: 0
        });
      }
      const entry = byQuery.get(key);
      entry.count += 1;
      entry.steps.push(r.stepIndex);
      entry.allocatedTokens += r.allocatedTokens;
      entry.injectedTokensEst += r.injectedTokensEst;
    }
    const items = Array.from(byQuery.values()).map(x => ({
      ...x,
      allocatedTokens: Math.round(x.allocatedTokens),
      injectedTokensEst: Math.round(x.injectedTokensEst)
    }));
    return {
      kind: 'searches',
      uniqueCount: items.length,
      totalCalls: records.length,
      items
    };
  }

  const byLabel = new Map();
  for (const r of records) {
    const lbl = (r.detail.genericLabel || '').trim();
    if (!lbl) continue;
    if (!byLabel.has(lbl)) {
      byLabel.set(lbl, { label: lbl.slice(0, 180), count: 0, allocatedTokens: 0 });
    }
    const entry = byLabel.get(lbl);
    entry.count += 1;
    entry.allocatedTokens += r.allocatedTokens;
  }
  const items = Array.from(byLabel.values())
    .map(x => ({ ...x, allocatedTokens: Math.round(x.allocatedTokens) }))
    .sort((a, b) => (b.count - a.count) || (b.allocatedTokens - a.allocatedTokens))
    .slice(0, 40);
  return {
    kind: 'generic',
    totalCalls: records.length,
    items
  };
}

function extractModelSelection(content) {
  if (typeof content !== 'string') return null;
  const m = content.match(/Model Selection`\s+from\s+[^\n.]*?\s+to\s+([^.\n<]+?)(?:\.\s*No need|\.?\s*<\/USER_SETTINGS_CHANGE>|\.\s*$|\n|$)/i);
  if (!m) return null;
  const raw = m[1].trim();
  return raw && raw.toLowerCase() !== 'none' ? raw : null;
}

function normalizeModelLabelToId(label) {
  return String(label || '')
    .trim()
    .toLowerCase()
    .replace(/[()]/g, ' ')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function resolveModelId(raw, availableMap, labelToIdMap) {
  if (!raw || raw === 'unknown') return 'unknown';
  if (availableMap && availableMap.has(raw)) return raw;
  const lower = String(raw).trim().toLowerCase();
  if (labelToIdMap && labelToIdMap.has(lower)) return labelToIdMap.get(lower);
  if (/[\s()]/.test(raw)) {
    const norm = normalizeModelLabelToId(raw);
    if (norm) return norm;
  }
  return raw;
}

function parseTranscript(transcriptPath, options = {}) {
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  return parseTranscriptRaw(raw, options);
}

async function parseTranscriptAsync(transcriptPath, options = {}) {
  const raw = await fs.promises.readFile(transcriptPath, 'utf8');
  return parseTranscriptRaw(raw, options);
}

const MAX_AGENT_TREE_DEPTH = 5;
const parentLookup = new Map(); // childSessionId -> parentSessionId
const agentMetaCache = new Map(); // id -> { mtimeMs, sizeBytes, meta }

function isHeadlessCliWorkerCommand(cmd) {
  if (!cmd || typeof cmd !== 'string') return null;
  const rx = /(?:^|[;&|]\s*|\$\([^)]*=\s*)(?:&\s*)?["']?(?:[A-Za-z]:)?[^"'\r\n]*?(?:[\\/]|^)(agy|claude|codex|gemini|opencode)(?:\.exe|\.cmd|\.ps1)?["']?\s+(?:--print|--prompt|-p)\b/im;
  const m = cmd.match(rx);
  if (m) return m[1].toLowerCase();
  if (cmd.includes('<truncated') && /\b(?:worker\s+launched\s+by|TASK\s+ID:|headless\s+(?:worker|agent))\b/i.test(cmd)) {
    return 'worker';
  }
  return null;
}

function extractCliModelFlag(cmd) {
  if (!cmd || typeof cmd !== 'string') return '';
  const m = cmd.match(/(?:--model|-m)\s+["']?([^"'\s;|&]+)["']?/i);
  return m ? m[1] : '';
}

function extractConversationIdFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const m = text.match(/"conversationId"\s*:\s*"([a-zA-Z0-9_-]{8,})"/);
  return m ? m[1] : null;
}

function extractTaskIdFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const m = text.match(/(?:task id:\s*|Task id\s+")([a-zA-Z0-9_-]+\/task-\d+)/i);
  return m ? m[1] : null;
}

function extractExitCodeFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const m = text.match(/exited with code\s+(-?\d+)/i);
  return m ? Number(m[1]) : null;
}

function unquoteArgValue(val) {
  return typeof unquoteArg === 'function' ? unquoteArg(val) : (typeof val === 'string' ? val.trim() : '');
}

function parseTranscriptRaw(raw, options = {}) {
  const includeSteps = options.includeSteps !== false;
  const includeAgentMeta = options.includeAgentMeta === true || includeSteps;
  const lines = raw.split(/\r?\n/);

  let firstPrompt = '';
  let firstEventAt = '';
  let lastEventAt = '';
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let llmSteps = 0;
  let totalSteps = 0;
  const modelsSet = new Set();
  const modelBreakdownMap = Object.create(null);
  const toolCounts = Object.create(null);
  const toolsMap = Object.create(null);
  const toolRecordsMap = includeSteps ? Object.create(null) : null;
  const skillsMap = Object.create(null);
  const bucketsMap = Object.create(null);
  const steps = includeSteps ? [] : null;
  let pendingSkills = [];
  let pendingTools = [];
  let pendingToolCallRefs = [];
  let lastLlmStepRef = null;
  const subagentIdsSet = new Set();
  const agentInvocations = [];
  const pendingSubagentSpawns = [];
  const pendingCliWorkers = [];
  const sendMessageCounts = {};
  const invocationsByConvId = new Map();
  const invocationsByTaskId = new Map();
  let activeModel = null;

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
    if (ev.created_at) {
      if (!firstEventAt) firstEventAt = ev.created_at;
      lastEventAt = ev.created_at;
    }

    if (ev.type === 'USER_INPUT') {
      pendingSkills = [];
      pendingTools = [];
      pendingToolCallRefs = [];
      lastLlmStepRef = null;
      const selectedModel = extractModelSelection(ev.content);
      if (selectedModel) {
        activeModel = selectedModel;
      }
      const text = cleanPromptText(ev.content);
      if (!firstPrompt && text) firstPrompt = text;
      if (includeSteps) {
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
          cumulativeTotal: inputTokens + outputTokens,
          cumulativeWithCache: inputTokens + cacheReadTokens + outputTokens,
          genericInjectedEst: 0,
          toolCalls: [],
          toolDetails: [],
          skills: [],
          preview: text.slice(0, 180)
        });
      }
      continue;
    }

    if (ev.type === 'SYSTEM_MESSAGE' && typeof ev.content === 'string') {
      if (includeAgentMeta) {
        const msgTime = ev.created_at || '';
        const senderMatch = ev.content.match(/sender=([a-zA-Z0-9_/-]+)/);
        const sender = senderMatch ? senderMatch[1] : '';
        const taskId = extractTaskIdFromText(ev.content) || (sender.includes('/task-') ? sender : null);
        if (taskId && invocationsByTaskId.has(taskId)) {
          const inv = invocationsByTaskId.get(taskId);
          if (msgTime) inv.completedAt = msgTime;
          const exitCode = extractExitCodeFromText(ev.content);
          inv.status = exitCode === null ? 'DONE' : (exitCode === 0 ? 'DONE' : 'ERROR');
          inv.exitCode = exitCode;
          if (!inv.conversationId) {
            const convId = extractConversationIdFromText(ev.content);
            if (convId) {
              inv.conversationId = convId;
              inv.linkedBy = 'output-id';
              subagentIdsSet.add(convId);
              invocationsByConvId.set(convId, inv);
            }
          }
        } else if (sender && invocationsByConvId.has(sender)) {
          const inv = invocationsByConvId.get(sender);
          if (msgTime) inv.completedAt = msgTime;
          if (inv.status === 'RUNNING' || inv.status === 'UNKNOWN') inv.status = 'DONE';
        }
      }
      continue;
    }

    if (ev.type === 'GENERIC' && typeof ev.content === 'string') {
      if (includeAgentMeta) {
        const convId = extractConversationIdFromText(ev.content);
        if (convId && /Created the following subagent/i.test(ev.content)) {
          subagentIdsSet.add(convId);
          let inv = pendingSubagentSpawns.shift();
          if (!inv) {
            inv = {
              kind: 'subagent',
              stepIndex: ev.step_index ?? totalSteps - 1,
              startedAt: ev.created_at || '',
              role: 'Subagente',
              typeName: 'subagent',
              model: '',
              workspace: '',
              promptPreview: '',
              conversationId: null,
              taskId: null,
              completedAt: null,
              status: 'RUNNING',
              linkedBy: 'native',
              messageCount: 0
            };
            agentInvocations.push(inv);
          }
          inv.conversationId = convId;
          inv.linkedBy = 'native';
          inv.status = 'RUNNING';
          invocationsByConvId.set(convId, inv);
        } else if (pendingCliWorkers.length > 0) {
          const taskId = extractTaskIdFromText(ev.content);
          const inv = pendingCliWorkers.shift();
          if (taskId) {
            inv.taskId = taskId;
            inv.status = 'RUNNING';
            invocationsByTaskId.set(taskId, inv);
          } else {
            const exitCode = extractExitCodeFromText(ev.content);
            if (ev.created_at) inv.completedAt = ev.created_at;
            inv.status = exitCode === null ? 'DONE' : (exitCode === 0 ? 'DONE' : 'ERROR');
            inv.exitCode = exitCode;
          }
          if (convId && !inv.conversationId) {
            inv.conversationId = convId;
            inv.linkedBy = 'output-id';
            subagentIdsSet.add(convId);
            invocationsByConvId.set(convId, inv);
          }
        }
      } else if (ev.content.includes('conversationId') && /Created the following subagent/i.test(ev.content)) {
        const convId = extractConversationIdFromText(ev.content);
        if (convId) subagentIdsSet.add(convId);
      }
      const est = Math.round(ev.content.length / 4);
      if (lastLlmStepRef) {
        lastLlmStepRef.genericInjectedEst += est;
      }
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
      if (includeSteps && pendingToolCallRefs.length > 0) {
        const callShare = est / pendingToolCallRefs.length;
        for (const ref of pendingToolCallRefs) {
          ref.injectedTokensEst += callShare;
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
      let modelName;
      if (ev.model) {
        modelName = String(ev.model);
        activeModel = modelName;
        modelsSet.add(modelName);
      } else if (activeModel) {
        modelName = activeModel;
        modelsSet.add(modelName);
      } else {
        modelName = 'unknown';
      }

      if (!modelBreakdownMap[modelName]) {
        modelBreakdownMap[modelName] = {
          id: modelName,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          totalWithCacheTokens: 0,
          llmSteps: 0
        };
      }
      modelBreakdownMap[modelName].inputTokens += inTok;
      modelBreakdownMap[modelName].cacheReadTokens += cacheTok;
      modelBreakdownMap[modelName].outputTokens += outTok;
      modelBreakdownMap[modelName].totalTokens += inTok + outTok;
      modelBreakdownMap[modelName].totalWithCacheTokens += inTok + cacheTok + outTok;
      modelBreakdownMap[modelName].llmSteps += 1;

      const dateKey = typeof ev.created_at === 'string' && ev.created_at.length >= 10
        ? ev.created_at.slice(0, 10)
        : 'unknown';
      const bucketKey = `${dateKey}|${modelName}`;
      if (!bucketsMap[bucketKey]) {
        bucketsMap[bucketKey] = {
          date: dateKey,
          model: modelName,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          llmSteps: 0
        };
      }
      bucketsMap[bucketKey].inputTokens += inTok;
      bucketsMap[bucketKey].cacheReadTokens += cacheTok;
      bucketsMap[bucketKey].outputTokens += outTok;
      bucketsMap[bucketKey].llmSteps += 1;

      const stepSkillsSet = new Set();
      const stepToolsSet = new Set();
      const stepToolDetails = [];
      const currentCallRefs = [];
      const rawToolCalls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
      const callTokShare = rawToolCalls.length > 0 ? (inTok + outTok) / rawToolCalls.length : 0;
      const stepIdxVal = ev.step_index ?? totalSteps - 1;
      const tools = rawToolCalls.map(tc => {
        const detail = extractToolDetail(tc);
        const name = detail.name;
        if (includeSteps) {
          stepToolDetails.push(detail);
          const rec = {
            stepIndex: stepIdxVal,
            detail,
            allocatedTokens: callTokShare,
            injectedTokensEst: 0
          };
          if (!toolRecordsMap[name]) toolRecordsMap[name] = [];
          toolRecordsMap[name].push(rec);
          currentCallRefs.push(rec);
        }
        toolCounts[name] = (toolCounts[name] || 0) + 1;
        stepToolsSet.add(name);
        ensureMetric(toolsMap, name).calls += 1;
        for (const sk of extractSkillsFromToolCall(tc)) {
          stepSkillsSet.add(sk);
          ensureMetric(skillsMap, sk).calls += 1;
        }
        if (includeAgentMeta) {
          const lowerName = name.toLowerCase();
          const args = (tc && (tc.args || tc.arguments) && typeof (tc.args || tc.arguments) === 'object')
            ? (tc.args || tc.arguments)
            : {};
          if (lowerName === 'invoke_subagent') {
            const inv = {
              kind: 'subagent',
              stepIndex: stepIdxVal,
              startedAt: ev.created_at || '',
              role: unquoteArgValue(args.Role || args.role || '') || unquoteArgValue(args.TypeName || args.typeName || '') || 'Subagente',
              typeName: unquoteArgValue(args.TypeName || args.typeName || 'subagent'),
              model: unquoteArgValue(args.Model || args.model || ''),
              workspace: unquoteArgValue(args.Workspace || args.workspace || ''),
              promptPreview: unquoteArgValue(args.Prompt || args.prompt || '').slice(0, 180),
              conversationId: null,
              taskId: null,
              completedAt: null,
              status: 'PENDING',
              linkedBy: 'native',
              messageCount: 0
            };
            agentInvocations.push(inv);
            pendingSubagentSpawns.push(inv);
          } else if (lowerName === 'send_message') {
            const recipient = unquoteArgValue(args.Recipient || args.recipient || '');
            if (recipient) {
              sendMessageCounts[recipient] = (sendMessageCounts[recipient] || 0) + 1;
            }
          } else if (lowerName === 'run_workflow' || lowerName === 'swarm') {
            const inv = {
              kind: lowerName === 'run_workflow' ? 'workflow' : 'swarm',
              stepIndex: stepIdxVal,
              startedAt: ev.created_at || '',
              role: unquoteArgValue(args.Description || args.title || args.name || '') || name,
              typeName: name,
              model: unquoteArgValue(args.model || ''),
              workspace: unquoteArgValue(args.workspace || ''),
              promptPreview: unquoteArgValue(args.brief || args.Description || '').slice(0, 180),
              conversationId: null,
              taskId: null,
              completedAt: null,
              status: 'DONE',
              linkedBy: 'none',
              messageCount: 0
            };
            agentInvocations.push(inv);
          } else if (lowerName === 'run_command') {
            const cmd = unquoteArgValue(args.CommandLine || args.command || '');
            const cliName = isHeadlessCliWorkerCommand(cmd);
            if (cliName) {
              const inv = {
                kind: 'cli_worker',
                stepIndex: stepIdxVal,
                startedAt: ev.created_at || '',
                role: unquoteArgValue(args.toolSummary || args.summary || '') || `CLI Worker (${cliName})`,
                typeName: `${cliName}-cli`,
                model: extractCliModelFlag(cmd),
                workspace: '',
                promptPreview: cmd.slice(0, 180),
                conversationId: null,
                taskId: null,
                completedAt: null,
                status: 'PENDING',
                linkedBy: 'none',
                messageCount: 0
              };
              agentInvocations.push(inv);
              pendingCliWorkers.push(inv);
            }
          }
        }
        return name;
      });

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
      pendingToolCallRefs = includeSteps ? currentCallRefs : [];

      if (includeSteps) {
        const stepObj = {
          stepIndex: ev.step_index ?? totalSteps - 1,
          type: 'PLANNER_RESPONSE',
          createdAt: ev.created_at || '',
          model: modelName,
          inputTokens: inTok,
          cacheReadTokens: cacheTok,
          outputTokens: outTok,
          cumulativeInput: inputTokens,
          cumulativeOutput: outputTokens,
          cumulativeTotal: inputTokens + outputTokens,
          cumulativeWithCache: inputTokens + cacheReadTokens + outputTokens,
          genericInjectedEst: 0,
          toolCalls: tools,
          toolDetails: stepToolDetails,
          skills: stepSkills,
          preview: typeof ev.content === 'string' ? ev.content.slice(0, 140) : ''
        };
        steps.push(stepObj);
        lastLlmStepRef = stepObj;
      }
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
  const tools = finalizeMetrics(toolsMap).map(t => {
    if (!includeSteps) return t;
    const summary = buildToolSummary(t.name, toolRecordsMap[t.name]);
    return summary ? { ...t, summary } : t;
  });
  const totalTokens = inputTokens + outputTokens;
  const totalWithCacheTokens = inputTokens + cacheReadTokens + outputTokens;
  const durationMs = firstEventAt && lastEventAt
    ? Math.max(0, new Date(lastEventAt).getTime() - new Date(firstEventAt).getTime())
    : 0;
  const modelBreakdown = Object.values(modelBreakdownMap)
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const result = {
    firstPrompt: firstPrompt || '(Sin prompt de usuario)',
    firstEventAt,
    lastEventAt,
    durationMs,
    models: Array.from(modelsSet),
    modelBreakdown,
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
    subagentIds: Array.from(subagentIdsSet),
    buckets: Object.values(bucketsMap)
  };
  if (includeAgentMeta) {
    for (const inv of agentInvocations) {
      if (inv.conversationId && sendMessageCounts[inv.conversationId]) {
        inv.messageCount = sendMessageCounts[inv.conversationId];
      }
    }
    result.agentInvocations = agentInvocations;
  }
  if (includeSteps) result.steps = steps;
  return result;
}

function yieldEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

async function getCachedSessionSummary(item) {
  const cached = summaryCache.get(item.id);
  if (cached && cached.mtimeMs === item.stat.mtimeMs && cached.sizeBytes === item.stat.size) {
    return cached.summary;
  }
  const parsed = await parseTranscriptAsync(item.transcriptPath, { includeSteps: false });
  await yieldEventLoop();
  const summary = {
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
    skills: parsed.skills,
    subagentIds: parsed.subagentIds || [],
    buckets: parsed.buckets
  };
  if (Array.isArray(summary.subagentIds)) {
    for (const childId of summary.subagentIds) {
      if (childId && childId !== item.id) parentLookup.set(childId, item.id);
    }
  }
  summaryCache.set(item.id, {
    mtimeMs: item.stat.mtimeMs,
    sizeBytes: item.stat.size,
    summary
  });
  return summary;
}

async function scanAllCandidates() {
  let entries;
  try {
    entries = await fs.promises.readdir(BRAIN_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = entries.filter(ent => ent.isDirectory()).map(ent => ent.name);
  const candidates = [];
  const CONCURRENCY = 24;
  for (let i = 0; i < dirs.length; i += CONCURRENCY) {
    const batch = dirs.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async (id) => {
      const transcriptPath = path.join(BRAIN_DIR, id, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const stat = await fs.promises.stat(transcriptPath);
        if (!stat.isFile()) return null;
        return { id, transcriptPath, stat };
      } catch {
        return null;
      }
    }));
    for (const r of results) {
      if (r) candidates.push(r);
    }
  }
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  return candidates;
}

async function getSessionCandidates(limit = 200) {
  const now = Date.now();
  if (candidatesCache.fetchedAtMs > 0 && (now - candidatesCache.fetchedAtMs) < CANDIDATES_CACHE_TTL_MS) {
    const all = candidatesCache.all;
    return {
      candidates: limit > 0 ? all.slice(0, limit) : all,
      totalAvailableSessions: all.length
    };
  }
  if (!candidatesCache.inFlight) {
    candidatesCache.inFlight = scanAllCandidates()
      .then(all => {
        candidatesCache.all = all;
        candidatesCache.fetchedAtMs = Date.now();
        return all;
      })
      .finally(() => {
        candidatesCache.inFlight = null;
      });
  }
  const all = await candidatesCache.inFlight;
  return {
    candidates: limit > 0 ? all.slice(0, limit) : all,
    totalAvailableSessions: all.length
  };
}

async function listSessions(limit = 200) {
  const { candidates, totalAvailableSessions } = await getSessionCandidates(limit);
  const sessions = [];
  for (const item of candidates) {
    try {
      const full = await getCachedSessionSummary(item);
      const { buckets, subagentIds, ...publicSummary } = full;
      const parentId = parentLookup.get(full.id) || null;
      sessions.push({
        ...publicSummary,
        parentSessionId: parentId,
        isSubagent: Boolean(parentId),
        hasSubagents: Array.isArray(subagentIds) && subagentIds.length > 0,
        subagentCount: Array.isArray(subagentIds) ? subagentIds.length : 0
      });
    } catch {
      // Omitir sesiones ilegibles
    }
  }
  return { sessions, totalAvailableSessions };
}

function getISOWeekInfo(dateStr) {
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  if (Number.isNaN(d.getTime())) return null;
  const dayNum = d.getUTCDay() || 7;
  const thursday = new Date(d.getTime());
  thursday.setUTCDate(thursday.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((thursday - yearStart) / 86400000) + 1) / 7);
  const weekYear = thursday.getUTCFullYear();
  const monday = new Date(d.getTime());
  monday.setUTCDate(monday.getUTCDate() + 1 - dayNum);
  const sunday = new Date(monday.getTime());
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  const fmtDM = dt => `${String(dt.getUTCDate()).padStart(2, '0')}/${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
  return {
    key: `${weekYear}-W${String(weekNo).padStart(2, '0')}`,
    label: `S${String(weekNo).padStart(2, '0')} · ${weekYear}`,
    range: `${fmtDM(monday)}–${fmtDM(sunday)}`,
    year: weekYear,
    week: weekNo
  };
}

function deriveModelFamily(id, label) {
  const base = (label || id || 'unknown').trim();
  const noEffort = base.replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (noEffort && noEffort !== id) return noEffort;
  return String(id || 'unknown')
    .replace(/-(xhigh|high|medium|low|none|max)$/i, '')
    .replace(/^gemini-4-/i, 'Gemini ')
    .replace(/^gemini-/i, 'Gemini ')
    .replace(/^claude-/i, 'Claude ')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

function parseAgyModelsOutput(raw) {
  const clean = String(raw || '')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\r/g, '\n');
  const models = [];
  const seen = new Set();
  for (const line of clean.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/fetching available models/i.test(trimmed)) continue;
    const m = trimmed.match(/^([a-zA-Z0-9][a-zA-Z0-9._-]*)\s{2,}(.+)$/)
      || trimmed.match(/^([a-zA-Z0-9][a-zA-Z0-9._-]*)\s+([A-Z].+)$/);
    if (!m) continue;
    const id = m[1].trim();
    const label = m[2].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label, family: deriveModelFamily(id, label) });
  }
  return models;
}

function fetchAvailableModels(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && (now - modelsCache.fetchedAtMs) < MODELS_CACHE_TTL_MS && (modelsCache.models.length > 0 || modelsCache.unavailable)) {
    return Promise.resolve({
      models: modelsCache.models,
      updatedAt: modelsCache.updatedAt,
      source: modelsCache.models.length > 0 ? 'cache' : 'fallback',
      error: modelsCache.error
    });
  }
  if (modelsCache.inFlight) return modelsCache.inFlight;

  modelsCache.inFlight = new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    const finish = (payload) => {
      if (finished) return;
      finished = true;
      modelsCache.inFlight = null;
      resolve(payload);
    };

    if (AGY_BRIDGE_URL) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      fetch(`${AGY_BRIDGE_URL}/models`, { signal: ctrl.signal })
        .then(r => r.json())
        .then(data => {
          clearTimeout(timer);
          const parsed = parseAgyModelsOutput(data && data.stdout ? data.stdout : '');
          if (parsed.length > 0) {
            modelsCache.models = parsed;
            modelsCache.updatedAt = new Date().toISOString();
            modelsCache.fetchedAtMs = Date.now();
            modelsCache.source = 'agy-bridge';
            modelsCache.error = null;
            modelsCache.unavailable = false;
            return finish({
              models: parsed,
              updatedAt: modelsCache.updatedAt,
              source: 'agy-bridge',
              error: null
            });
          }
          modelsCache.error = (data && (data.stderr || data.error)) || 'agy-bridge no devolvió modelos';
          modelsCache.fetchedAtMs = Date.now();
          return finish({
            models: modelsCache.models,
            updatedAt: modelsCache.updatedAt,
            source: modelsCache.models.length ? 'cache' : 'fallback',
            error: modelsCache.error
          });
        })
        .catch(err => {
          clearTimeout(timer);
          modelsCache.error = `Bridge agy no accesible (${AGY_BRIDGE_URL}): ${err.message}`;
          modelsCache.fetchedAtMs = Date.now();
          modelsCache.unavailable = true;
          return finish({
            models: modelsCache.models,
            updatedAt: modelsCache.updatedAt,
            source: modelsCache.models.length ? 'cache' : 'fallback',
            error: modelsCache.error
          });
        });
      return;
    }

    let child;
    try {
      child = spawn('agy', ['models'], { cwd: WORKSPACE_DIR, windowsHide: true });
    } catch (err) {
      modelsCache.error = err.message;
      return finish({
        models: modelsCache.models,
        updatedAt: modelsCache.updatedAt,
        source: modelsCache.models.length ? 'cache' : 'fallback',
        error: err.message
      });
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      modelsCache.error = 'Timeout al consultar agy models';
      finish({
        models: modelsCache.models,
        updatedAt: modelsCache.updatedAt,
        source: modelsCache.models.length ? 'cache' : 'fallback',
        error: modelsCache.error
      });
    }, 15000);

    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', err => {
      clearTimeout(timer);
      modelsCache.error = err.message;
      modelsCache.fetchedAtMs = Date.now();
      if (err && err.code === 'ENOENT') modelsCache.unavailable = true;
      finish({
        models: modelsCache.models,
        updatedAt: modelsCache.updatedAt,
        source: modelsCache.models.length ? 'cache' : 'fallback',
        error: err.message
      });
    });
    child.on('close', code => {
      clearTimeout(timer);
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) {
        modelsCache.models = parsed;
        modelsCache.updatedAt = new Date().toISOString();
        modelsCache.fetchedAtMs = Date.now();
        modelsCache.source = 'agy-cli';
        modelsCache.error = null;
        return finish({
          models: parsed,
          updatedAt: modelsCache.updatedAt,
          source: 'agy-cli',
          error: null
        });
      }
      modelsCache.error = stderr.trim() || `agy models devolvió código ${code}`;
      finish({
        models: modelsCache.models,
        updatedAt: modelsCache.updatedAt,
        source: modelsCache.models.length ? 'cache' : 'fallback',
        error: modelsCache.error
      });
    });
  });

  return modelsCache.inFlight;
}

function computePeriodMeta(dateStr, granularity) {
  if (!dateStr || dateStr === 'unknown') return null;
  if (granularity === 'day') {
    const [yr, mo, dy] = dateStr.split('-');
    return { key: dateStr, label: `${dy}/${mo}`, range: `${dy}/${mo}/${yr}` };
  }
  if (granularity === 'week') {
    const w = getISOWeekInfo(dateStr);
    return w ? { key: w.key, label: w.label, range: w.range } : null;
  }
  const key = dateStr.slice(0, 7);
  const [yr, mo] = key.split('-');
  const monthNames = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  return { key, label: `${monthNames[Number(mo) - 1] || mo} ${yr}`, range: '' };
}

async function buildDashboard({ limit = 0, granularity = 'month', day = '', from = '', to = '', showAll = false, refreshModels = false } = {}) {
  const { candidates, totalAvailableSessions } = await getSessionCandidates(limit);
  const availInfo = await fetchAvailableModels(refreshModels);
  const availableMap = new Map(availInfo.models.map(m => [m.id, m]));
  const dayFilter = /^\d{4}-\d{2}-\d{2}$/.test(String(day || '').trim())
    ? String(day).trim()
    : '';
  const rawFrom = String(from || '').trim();
  const rawTo = String(to || '').trim();

  // First pass: collect cached summaries and all available period keys for the dropdowns
  const loadedSummaries = [];
  const availablePeriodsMap = new Map();

  for (const item of candidates) {
    let summary;
    try {
      summary = await getCachedSessionSummary(item);
    } catch {
      continue;
    }
    loadedSummaries.push(summary);
    const fallbackDate = summary.updatedAt && summary.updatedAt.length >= 10
      ? summary.updatedAt.slice(0, 10)
      : 'unknown';
    for (const b of (summary.buckets || [])) {
      const dateStr = b.date && b.date !== 'unknown' ? b.date : fallbackDate;
      const pm = computePeriodMeta(dateStr, granularity);
      if (pm && !availablePeriodsMap.has(pm.key)) {
        availablePeriodsMap.set(pm.key, pm);
      }
    }
  }

  const availablePeriods = Array.from(availablePeriodsMap.values())
    .sort((a, b) => a.key.localeCompare(b.key));

  // Resolve effective [fromKey, toKey] filter
  let fromKey = '';
  let toKey = '';
  if (!dayFilter && availablePeriods.length > 0) {
    const keys = availablePeriods.map(p => p.key);
    let sIdx = rawFrom ? keys.indexOf(rawFrom) : -1;
    let eIdx = rawTo ? keys.indexOf(rawTo) : -1;

    if (granularity === 'day' && !showAll && sIdx < 0 && eIdx < 0) {
      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const monthStart = `${yyyy}-${mm}-01`;
      const todayStr = `${yyyy}-${mm}-${dd}`;
      const defStart = keys.findIndex(k => k >= monthStart && k <= todayStr);
      let defEnd = -1;
      for (let i = keys.length - 1; i >= 0; i--) {
        if (keys[i] >= monthStart && keys[i] <= todayStr) {
          defEnd = i;
          break;
        }
      }
      if (defStart >= 0 && defEnd >= defStart) {
        sIdx = defStart;
        eIdx = defEnd;
      }
    }

    if (sIdx < 0) sIdx = 0;
    if (eIdx < 0) eIdx = keys.length - 1;
    if (sIdx > eIdx) eIdx = sIdx;
    fromKey = keys[sIdx];
    toKey = keys[eIdx];
  }

  const periodsMap = new Map();
  const modelsMap = new Map();

  const labelToIdMap = new Map();
  for (const avail of availInfo.models) {
    if (avail.label) {
      labelToIdMap.set(String(avail.label).trim().toLowerCase(), avail.id);
    }
    modelsMap.set(avail.id, {
      id: avail.id,
      label: avail.label,
      family: avail.family,
      available: true,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      totalWithCacheTokens: 0,
      llmSteps: 0,
      sessionsSet: new Set()
    });
  }

  let totalInput = 0;
  let totalCache = 0;
  let totalOutput = 0;
  let totalLlmSteps = 0;
  let parsedSessions = 0;

  const ensureModelEntry = (id) => {
    if (!modelsMap.has(id)) {
      if (id === 'unknown') {
        modelsMap.set(id, {
          id: 'unknown',
          label: 'Sin registrar (legacy)',
          family: 'Sin registrar',
          available: false,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          totalWithCacheTokens: 0,
          llmSteps: 0,
          sessionsSet: new Set()
        });
      } else {
        const avail = availableMap.get(id);
        const label = avail ? avail.label : id;
        modelsMap.set(id, {
          id,
          label,
          family: avail ? avail.family : deriveModelFamily(id, label),
          available: Boolean(avail),
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          totalWithCacheTokens: 0,
          llmSteps: 0,
          sessionsSet: new Set()
        });
      }
    }
    return modelsMap.get(id);
  };

  const hasRangeFilter = !dayFilter && availablePeriods.length > 0 && (
    fromKey !== availablePeriods[0].key || toKey !== availablePeriods[availablePeriods.length - 1].key
  );

  for (const summary of loadedSummaries) {
    const fallbackDate = summary.updatedAt && summary.updatedAt.length >= 10
      ? summary.updatedAt.slice(0, 10)
      : 'unknown';

    const buckets = summary.buckets || [];
    const matchedBuckets = dayFilter
      ? buckets.filter(b => {
          const dStr = b.date && b.date !== 'unknown' ? b.date : fallbackDate;
          return dStr === dayFilter;
        })
      : hasRangeFilter
        ? buckets.filter(b => {
            const dStr = b.date && b.date !== 'unknown' ? b.date : fallbackDate;
            const pm = computePeriodMeta(dStr, granularity);
            return pm && pm.key >= fromKey && pm.key <= toKey;
          })
        : buckets;

    if (dayFilter || hasRangeFilter) {
      if (matchedBuckets.length === 0) continue;
      parsedSessions += 1;
      for (const b of matchedBuckets) {
        totalInput += b.inputTokens;
        totalCache += b.cacheReadTokens;
        totalOutput += b.outputTokens;
        totalLlmSteps += b.llmSteps;
      }
    } else {
      parsedSessions += 1;
      totalInput += summary.inputTokens;
      totalCache += summary.cacheReadTokens;
      totalOutput += summary.outputTokens;
      totalLlmSteps += summary.llmSteps;
    }

    for (const b of matchedBuckets) {
      const dateStr = b.date && b.date !== 'unknown' ? b.date : fallbackDate;
      const pm = computePeriodMeta(dateStr, granularity);
      if (pm) {
        if (!periodsMap.has(pm.key)) {
          periodsMap.set(pm.key, {
            key: pm.key,
            label: pm.label,
            range: pm.range,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            totalWithCacheTokens: 0,
            llmSteps: 0,
            sessionsSet: new Set()
          });
        }
        const pe = periodsMap.get(pm.key);
        pe.inputTokens += b.inputTokens;
        pe.cacheReadTokens += b.cacheReadTokens;
        pe.outputTokens += b.outputTokens;
        pe.totalTokens += b.inputTokens + b.outputTokens;
        pe.totalWithCacheTokens += b.inputTokens + b.cacheReadTokens + b.outputTokens;
        pe.llmSteps += b.llmSteps;
        pe.sessionsSet.add(summary.id);
      }

      const resolvedModelId = resolveModelId(b.model || 'unknown', availableMap, labelToIdMap);
      const me = ensureModelEntry(resolvedModelId);
      me.inputTokens += b.inputTokens;
      me.cacheReadTokens += b.cacheReadTokens;
      me.outputTokens += b.outputTokens;
      me.totalTokens += b.inputTokens + b.outputTokens;
      me.totalWithCacheTokens += b.inputTokens + b.cacheReadTokens + b.outputTokens;
      me.llmSteps += b.llmSteps;
      me.sessionsSet.add(summary.id);
    }
  }

  const periods = Array.from(periodsMap.values())
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(({ sessionsSet, ...rest }) => ({ ...rest, sessions: sessionsSet.size }));

  const models = Array.from(modelsMap.values())
    .map(({ sessionsSet, ...rest }) => ({ ...rest, sessions: sessionsSet.size }))
    .sort((a, b) => b.totalTokens - a.totalTokens || Number(b.available) - Number(a.available) || a.label.localeCompare(b.label, 'es'));

  return {
    granularity,
    day: dayFilter || null,
    from: fromKey || null,
    to: toKey || null,
    availablePeriods,
    limit: limit === 0 ? 'all' : limit,
    totalAvailableSessions,
    sessionsAnalyzed: parsedSessions,
    totals: {
      inputTokens: totalInput,
      cacheReadTokens: totalCache,
      outputTokens: totalOutput,
      totalTokens: totalInput + totalOutput,
      totalWithCacheTokens: totalInput + totalCache + totalOutput,
      llmSteps: totalLlmSteps
    },
    availableModelsMeta: {
      count: availInfo.models.length,
      source: availInfo.source,
      updatedAt: availInfo.updatedAt,
      error: availInfo.error
    },
    periods,
    models
  };
}

function getCachedAgentMeta(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  const transcriptPath = path.join(BRAIN_DIR, id, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath)) return null;
  const stat = fs.statSync(transcriptPath);
  const cached = agentMetaCache.get(id);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.sizeBytes === stat.size) {
    return cached.meta;
  }
  const parsed = parseTranscript(transcriptPath, { includeSteps: false, includeAgentMeta: true });
  const meta = {
    id,
    firstEventAt: parsed.firstEventAt,
    lastEventAt: parsed.lastEventAt,
    durationMs: parsed.durationMs,
    models: parsed.models,
    inputTokens: parsed.inputTokens,
    cacheReadTokens: parsed.cacheReadTokens,
    outputTokens: parsed.outputTokens,
    totalTokens: parsed.totalTokens,
    totalWithCacheTokens: parsed.totalWithCacheTokens,
    llmSteps: parsed.llmSteps,
    totalSteps: parsed.totalSteps,
    agentInvocations: parsed.agentInvocations || []
  };
  for (const inv of meta.agentInvocations) {
    if (inv.conversationId && inv.conversationId !== id) {
      parentLookup.set(inv.conversationId, id);
    }
  }
  agentMetaCache.set(id, { mtimeMs: stat.mtimeMs, sizeBytes: stat.size, meta });
  return meta;
}

function buildAgentTreeNodes(invocations, rootStartMs, depth, visited) {
  const nodes = [];
  for (const inv of (invocations || [])) {
    const startMs = inv.startedAt ? new Date(inv.startedAt).getTime() : rootStartMs;
    const childId = inv.conversationId || null;
    let childMeta = null;
    let children = [];
    if (childId && !visited.has(childId) && depth <= MAX_AGENT_TREE_DEPTH) {
      visited.add(childId);
      childMeta = getCachedAgentMeta(childId);
      if (childMeta && childMeta.agentInvocations && childMeta.agentInvocations.length > 0 && depth < MAX_AGENT_TREE_DEPTH) {
        children = buildAgentTreeNodes(childMeta.agentInvocations, rootStartMs, depth + 1, visited);
      }
    }

    const effectiveEndStr = inv.completedAt || (childMeta && childMeta.lastEventAt) || inv.startedAt || '';
    const endMs = effectiveEndStr ? new Date(effectiveEndStr).getTime() : startMs;
    const startOffsetMs = Math.max(0, Number.isFinite(startMs - rootStartMs) ? startMs - rootStartMs : 0);
    const endOffsetMs = Math.max(startOffsetMs, Number.isFinite(endMs - rootStartMs) ? endMs - rootStartMs : startOffsetMs);
    const durationMs = Math.max(0, endOffsetMs - startOffsetMs);

    nodes.push({
      id: childId || inv.taskId || `step-${inv.stepIndex}-${nodes.length}`,
      conversationId: childId,
      taskId: inv.taskId || null,
      kind: inv.kind,
      depth,
      stepIndex: inv.stepIndex,
      role: inv.role,
      typeName: inv.typeName,
      model: (childMeta && childMeta.models && childMeta.models[0]) || inv.model || '',
      models: (childMeta && childMeta.models) || (inv.model ? [inv.model] : []),
      workspace: inv.workspace || '',
      promptPreview: inv.promptPreview || '',
      status: inv.status || 'UNKNOWN',
      exitCode: typeof inv.exitCode === 'number' ? inv.exitCode : null,
      linkedBy: inv.linkedBy || 'none',
      hasTranscript: Boolean(childMeta),
      messageCount: inv.messageCount || 0,
      startedAt: inv.startedAt || '',
      completedAt: effectiveEndStr,
      startOffsetMs,
      endOffsetMs,
      durationMs,
      inputTokens: childMeta ? childMeta.inputTokens : 0,
      cacheReadTokens: childMeta ? childMeta.cacheReadTokens : 0,
      outputTokens: childMeta ? childMeta.outputTokens : 0,
      totalTokens: childMeta ? childMeta.totalTokens : 0,
      totalWithCacheTokens: childMeta ? childMeta.totalWithCacheTokens : 0,
      llmSteps: childMeta ? childMeta.llmSteps : 0,
      totalSteps: childMeta ? childMeta.totalSteps : 0,
      isParallel: false,
      wave: 1,
      children
    });
  }

  // Detect parallel overlaps and assign wave numbers among siblings
  const sortedByStart = [...nodes].sort((a, b) => a.startOffsetMs - b.startOffsetMs);
  let wave = 0;
  let waveEnd = -1;
  for (const n of sortedByStart) {
    if (n.startOffsetMs > waveEnd) {
      wave += 1;
      waveEnd = n.endOffsetMs;
    } else {
      waveEnd = Math.max(waveEnd, n.endOffsetMs);
    }
    n.wave = wave;
  }
  for (let i = 0; i < sortedByStart.length; i++) {
    const a = sortedByStart[i];
    for (let j = i + 1; j < sortedByStart.length; j++) {
      const b = sortedByStart[j];
      // Treat as parallel if intervals overlap by > 500ms or started within 3s of each other
      const overlap = Math.min(a.endOffsetMs, b.endOffsetMs) - Math.max(a.startOffsetMs, b.startOffsetMs);
      if (overlap > 500 || Math.abs(b.startOffsetMs - a.startOffsetMs) <= 3000) {
        a.isParallel = true;
        b.isParallel = true;
      }
    }
  }
  return sortedByStart;
}

function summarizeAgentTree(nodes, acc) {
  for (const n of nodes) {
    acc.totalNodes += 1;
    if (n.kind === 'cli_worker') acc.cliWorkerCount += 1;
    else acc.subagentCount += 1;
    if (n.depth > acc.maxDepth) acc.maxDepth = n.depth;
    if (n.endOffsetMs > acc.maxEndMs) acc.maxEndMs = n.endOffsetMs;
    if (n.hasTranscript) {
      acc.delegated.inputTokens += n.inputTokens;
      acc.delegated.cacheReadTokens += n.cacheReadTokens;
      acc.delegated.outputTokens += n.outputTokens;
      acc.delegated.totalTokens += n.totalTokens;
      acc.delegated.totalWithCacheTokens += n.totalWithCacheTokens;
      acc.delegated.llmSteps += n.llmSteps;
    }
    if (n.children && n.children.length > 0) summarizeAgentTree(n.children, acc);
  }
}

function getSessionDetail(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  const transcriptPath = path.join(BRAIN_DIR, id, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath)) return null;
  const stat = fs.statSync(transcriptPath);
  const parsed = parseTranscript(transcriptPath, { includeSteps: true, includeAgentMeta: true });
  for (const childId of (parsed.subagentIds || [])) {
    if (childId && childId !== id) parentLookup.set(childId, id);
  }
  const rootStartMs = parsed.firstEventAt ? new Date(parsed.firstEventAt).getTime() : 0;
  const visited = new Set([id]);
  const agentTree = buildAgentTreeNodes(parsed.agentInvocations || [], rootStartMs, 1, visited);
  const acc = {
    totalNodes: 0,
    subagentCount: 0,
    cliWorkerCount: 0,
    maxDepth: 0,
    maxEndMs: parsed.durationMs || 0,
    delegated: {
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      totalWithCacheTokens: 0,
      llmSteps: 0
    }
  };
  summarizeAgentTree(agentTree, acc);

  const own = {
    inputTokens: parsed.inputTokens,
    cacheReadTokens: parsed.cacheReadTokens,
    outputTokens: parsed.outputTokens,
    totalTokens: parsed.totalTokens,
    totalWithCacheTokens: parsed.totalWithCacheTokens,
    llmSteps: parsed.llmSteps
  };
  const consolidated = {
    inputTokens: own.inputTokens + acc.delegated.inputTokens,
    cacheReadTokens: own.cacheReadTokens + acc.delegated.cacheReadTokens,
    outputTokens: own.outputTokens + acc.delegated.outputTokens,
    totalTokens: own.totalTokens + acc.delegated.totalTokens,
    totalWithCacheTokens: own.totalWithCacheTokens + acc.delegated.totalWithCacheTokens,
    llmSteps: own.llmSteps + acc.delegated.llmSteps
  };

  return {
    id,
    updatedAt: parsed.lastEventAt || stat.mtime.toISOString(),
    sizeBytes: stat.size,
    parentSessionId: parentLookup.get(id) || null,
    agentTree,
    agentTotals: {
      own,
      delegated: acc.delegated,
      consolidated,
      totalNodes: acc.totalNodes,
      subagentCount: acc.subagentCount,
      cliWorkerCount: acc.cliWorkerCount,
      maxDepth: acc.maxDepth,
      timelineSpanMs: Math.max(parsed.durationMs || 0, acc.maxEndMs || 0)
    },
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

async function runAgyLight(promptText) {
  if (AGY_BRIDGE_URL) {
    const start = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 100000);
    try {
      const res = await fetch(`${AGY_BRIDGE_URL}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: promptText, model: LIGHT_MODEL }),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      const data = await res.json();
      return {
        ok: Boolean(data && data.ok),
        exitCode: data ? data.exitCode : null,
        model: (data && data.model) || LIGHT_MODEL,
        durationMs: (data && data.durationMs) || (Date.now() - start),
        stdout: (data && data.stdout) || '',
        stderr: (data && (data.stderr || data.error)) || ''
      };
    } catch (err) {
      clearTimeout(timer);
      const isAbort = err && err.name === 'AbortError';
      return {
        ok: false,
        model: LIGHT_MODEL,
        durationMs: Date.now() - start,
        stdout: '',
        stderr: isAbort
          ? 'Timeout de 100s esperando respuesta de agy-bridge.'
          : `No se pudo conectar con agy-bridge (${AGY_BRIDGE_URL}). Ejecutá en el host: node monitor-tokens/agy-bridge.js\nDetalle: ${err.message}`
      };
    }
  }

  return new Promise((resolve) => {
    const start = Date.now();
    const args = ['--print', promptText, '--model', LIGHT_MODEL, '--mode', 'plan', '--disable-slash-commands', '--print-timeout', '85s'];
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
      const msg = err && err.code === 'ENOENT'
        ? 'El CLI "agy" no está disponible dentro del contenedor Docker. Configurá AGY_BRIDGE_URL y ejecutá en el host: node monitor-tokens/agy-bridge.js'
        : err.message;
      resolve({
        ok: false,
        model: LIGHT_MODEL,
        durationMs: Date.now() - start,
        stdout,
        stderr: msg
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

const PRACTICE_RULES_GUIDE = [
  {
    id: 'cache_hit',
    category: 'general',
    title: 'Aprovechamiento de Caché',
    goodThreshold: '≥ 70% de cache_read sobre contexto total (en sesiones de ≥ 3 pasos)',
    badThreshold: '< 35% de cache_read con ≥ 20k input tokens nuevos',
    why: 'Reutilizar contexto en caché reduce drásticamente el consumo neto de entrada en turnos sucesivos.'
  },
  {
    id: 'tool_batching',
    category: 'general',
    title: 'Batching de Herramientas',
    goodThreshold: '≥ 2 pasos con múltiples tools en paralelo (≥ 25% de los pasos con tools)',
    badThreshold: 'Rachas de ≥ 3 pasos consecutivos ejecutando solo 1 lectura/búsqueda por turno',
    why: 'Agrupar lecturas independientes en un mismo turno evita reenviar el historial completo varias veces.'
  },
  {
    id: 'redundant_reads',
    category: 'general',
    title: 'Re-lecturas Redundantes de Archivos',
    goodThreshold: '≥ 3 archivos distintos leídos sin repetir ningún mismo archivo/rango',
    badThreshold: 'Leer el mismo archivo y rango ≥ 2 veces sin editarlo en el medio',
    why: 'Volver a leer contenido que ya está en la conversación duplica tokens de salida de tool e input posterior.'
  },
  {
    id: 'oversized_output',
    category: 'general',
    title: 'Salidas de Tool Gigantes',
    goodThreshold: 'Ningún paso inyecta más de 8.000 tokens estimados (~32 KB)',
    badThreshold: 'Uno o más pasos inyectan ≥ 8.000 tokens (~chars/4) de respuesta de tool',
    why: 'Volcar logs o archivos enteros sin filtrar infla el contexto para todos los turnos restantes.'
  },
  {
    id: 'context_growth',
    category: 'general',
    title: 'Longitud y Crecimiento de Contexto',
    goodThreshold: 'Sesión acotada (≤ 10 pasos y < 80k tokens netos)',
    badThreshold: '≥ 25 pasos LLM o pico ≥ 120k tokens en un solo turno sin compactar',
    why: 'Sesiones muy largas acumulan historial muerto; usar /compact o dividir tareas frena el gasto.'
  },
  {
    id: 'tokens_per_step',
    category: 'general',
    title: 'Consumo Neto por Paso',
    goodThreshold: 'Promedio ≤ 4.500 tokens (In+Out) por paso LLM (≥ 3 pasos)',
    badThreshold: 'Promedio ≥ 15.000 tokens (In+Out) por paso LLM (≥ 3 pasos)',
    why: 'Un costo neto alto por paso suele delatar falta de caché, prompts enormes o salidas muy largas.'
  },
  {
    id: 'model_sizing',
    category: 'general',
    title: 'Elección de Modelo vs Complejidad',
    goodThreshold: 'Modelo liviano/balanceado para tareas breves, o combinación de modelos según necesidad',
    badThreshold: 'Modelo pesado (Neon / Opus / XHigh / Orchestrator) en sesión trivial (≤ 3 pasos y < 1.200 output)',
    why: 'Reservar los modelos más grandes para tareas complejas ahorra cuota sin perder calidad.'
  },
  {
    id: 'wf_rag_json',
    category: 'workflow',
    title: 'Búsqueda Semántica (rag-json)',
    goodThreshold: 'Uso detectado de la skill rag-json para localizar código',
    badThreshold: 'No penaliza si no aplica; suma cuando se usa',
    why: 'Evita exploraciones masivas de directorios trayendo solo los archivos y símbolos relevantes.'
  },
  {
    id: 'wf_project_map',
    category: 'workflow',
    title: 'No leer project_map.json directo',
    goodThreshold: 'Ninguna lectura directa del JSON completo',
    badThreshold: 'Llamada a read_file / view_file sobre project_map.json',
    why: 'Según el flujo Agentes_IA, project_map.json debe consultarse vía rag-json para no saturar el contexto.'
  },
  {
    id: 'wf_subagents',
    category: 'workflow',
    title: 'Delegación a Subagentes',
    goodThreshold: 'Uso de invoke_subagent / run_workflow / CLI workers para aislar investigación o tareas paralelas',
    badThreshold: 'Sesión extensa (≥ 18 pasos LLM) sin delegar contexto en ningún subagente (no aplica a sesiones hijas)',
    why: 'Aislar exploración pesada en subagentes mantiene limpio el contexto del agente principal.'
  },
  {
    id: 'subagent_parallelism',
    category: 'subagents',
    title: 'Paralelismo de Subagentes',
    goodThreshold: '≥ 2 subagentes hermanos ejecutados en paralelo (misma oleada)',
    badThreshold: '≥ 3 subagentes de nivel 1 ejecutados 100% de forma secuencial',
    why: 'Ejecutar subtareas independientes en paralelo reduce el tiempo total y el reenvío de contexto en el padre.'
  },
  {
    id: 'subagent_model_sizing',
    category: 'subagents',
    title: 'Modelo en Subagentes',
    goodThreshold: 'Subagentes ejecutados con modelo liviano o balanceado acorde al rol y tamaño de tarea',
    badThreshold: 'Modelo pesado (Neon / Opus / XHigh / Orchestrator) en roles de lectura/búsqueda o tareas triviales (≤ 3 pasos y < 1.200 output)',
    why: 'Los subagentes multiplican el consumo si todos heredan un modelo grande para explorar o resumir.'
  },
  {
    id: 'subagent_overhead',
    category: 'subagents',
    title: 'Micro-delegación / Overhead',
    goodThreshold: 'Subagentes con trabajo sustancial aislado (promedio ≥ 3 pasos o output delegado ≥ 1.500 tok)',
    badThreshold: 'Subagente con ≤ 1 paso o < 250 tokens de salida habiendo consumido ≥ 10k tokens de entrada',
    why: 'Abrir un subagente paga arranque en frío (system prompt y tools sin caché); delegar micro-tareas resulta más caro.'
  },
  {
    id: 'subagent_efficiency',
    category: 'subagents',
    title: 'Caché y Costo Consolidado de Subagentes',
    goodThreshold: 'Caché acumulado de hijos ≥ 65% (con ≥ 3 pasos en hijos)',
    badThreshold: 'Costo delegado alto (≥ 150k netos o > 3× el padre con ≥ 40k delegados) con caché < 40%, o caché < 35% con ≥ 25k input delegado',
    why: 'Delegar solo conviene si el costo oculto en los subagentes no supera con creces el ahorro del agente principal.'
  },
  {
    id: 'subagent_health',
    category: 'subagents',
    title: 'Salud, Anidamiento y Ping-Pong',
    goodThreshold: 'Todos en DONE, delegación plana (maxDepth === 1) y ≤ 1 mensaje extra por subagente',
    badThreshold: 'Subagentes en ERROR, anidamiento maxDepth ≥ 3, o ≥ 4 mensajes enviados a un mismo subagente',
    why: 'Errores, cadenas profundas o exceso de ida y vuelta desperdician tokens y señalan prompts iniciales incompletos.'
  }
];

function isHeavyModel(id) {
  return /neon|opus|xhigh|orchestrator/i.test(String(id || ''));
}

function flattenAgentTree(nodes, acc = []) {
  for (const n of (nodes || [])) {
    acc.push(n);
    if (Array.isArray(n.children) && n.children.length > 0) {
      flattenAgentTree(n.children, acc);
    }
  }
  return acc;
}

function isReadOnlySubagent(node) {
  const hay = `${node.typeName || ''} ${node.role || ''}`;
  return /code-reader|research|web-researcher|explorer/i.test(hay);
}

function analyzeSessionPractices(detail, { includeWorkflowRules = true } = {}) {
  const steps = detail.steps || [];
  const llm = steps.filter(s => s.type === 'PLANNER_RESPONSE');
  const llmCount = llm.length;
  const totalCtx = (detail.inputTokens || 0) + (detail.cacheReadTokens || 0);
  const cacheHitPct = totalCtx > 0 ? Math.round(((detail.cacheReadTokens || 0) / totalCtx) * 100) : 0;
  const avgNetPerStep = llmCount > 0 ? Math.round((detail.totalTokens || 0) / llmCount) : 0;

  let score = 72;
  const goods = [];
  const alerts = [];

  // 1. Cache Hit Rate
  if (llmCount >= 3 && totalCtx > 0) {
    if (cacheHitPct >= 70) {
      score += 10;
      goods.push({
        ruleId: 'cache_hit',
        category: 'general',
        title: `Alto aprovechamiento de caché (${cacheHitPct}%)`,
        detail: `${detail.cacheReadTokens.toLocaleString('es-AR')} tokens reutilizados de ${totalCtx.toLocaleString('es-AR')} de contexto total.`,
        steps: [],
        impactTokens: detail.cacheReadTokens
      });
    } else if (cacheHitPct < 35 && detail.inputTokens >= 20000) {
      score -= 18;
      alerts.push({
        ruleId: 'cache_hit',
        category: 'general',
        severity: 'high',
        title: `Bajo aprovechamiento de caché (${cacheHitPct}%)`,
        detail: `Se enviaron ${detail.inputTokens.toLocaleString('es-AR')} tokens de input nuevo con poca reutilización de caché.`,
        steps: [],
        impactTokens: Math.round(detail.inputTokens * 0.5)
      });
    }
  }

  // 2. Tool Batching (parallel vs sequential single-read streaks)
  const stepsWithTools = llm.filter(s => (s.toolDetails || []).length > 0);
  const batchedSteps = stepsWithTools.filter(s => (s.toolDetails || []).length >= 2);
  let curStreak = [];
  const badStreaks = [];
  for (const s of llm) {
    const td = s.toolDetails || [];
    if (td.length === 1 && td[0].isRead) {
      curStreak.push(s);
    } else {
      if (curStreak.length >= 3) badStreaks.push([...curStreak]);
      curStreak = [];
    }
  }
  if (curStreak.length >= 3) badStreaks.push([...curStreak]);

  if (badStreaks.length > 0) {
    const allStreakSteps = badStreaks.flat();
    const estImpact = allStreakSteps.slice(1).reduce((a, s) => a + s.inputTokens, 0);
    score -= Math.min(18, 10 + badStreaks.length * 4);
    alerts.push({
      ruleId: 'tool_batching',
      category: 'general',
      severity: 'medium',
      title: `Lecturas secuenciales sin agrupar (${badStreaks.length} ${badStreaks.length === 1 ? 'racha' : 'rachas'})`,
      detail: `${allStreakSteps.length} turnos seguidos llamando a 1 sola tool de lectura/búsqueda por paso en vez de agruparlas en paralelo.`,
      steps: allStreakSteps.slice(0, 8).map(s => s.stepIndex),
      impactTokens: estImpact
    });
  } else if (batchedSteps.length >= 2 && stepsWithTools.length > 0 && (batchedSteps.length / stepsWithTools.length) >= 0.25) {
    score += 8;
    goods.push({
      ruleId: 'tool_batching',
      category: 'general',
      title: `Buen batching en paralelo (${batchedSteps.length} pasos)`,
      detail: `${Math.round((batchedSteps.length / stepsWithTools.length) * 100)}% de los pasos con tools agruparon 2+ llamadas juntas.`,
      steps: batchedSteps.slice(0, 6).map(s => s.stepIndex),
      impactTokens: 0
    });
  }

  // 3. Redundant file re-reads (without edit in between)
  const readSeen = new Map();
  const distinctFiles = new Set();
  const duplicates = [];
  for (const s of llm) {
    for (const td of s.toolDetails || []) {
      if (!td.path) continue;
      if (td.isWrite) {
        // Editing a file invalidates previous reads of that file
        for (const key of Array.from(readSeen.keys())) {
          if (key.startsWith(`${td.path}|`)) readSeen.delete(key);
        }
        continue;
      }
      if (td.isRead && /read_file|view_file/i.test(td.name)) {
        distinctFiles.add(td.path);
        const key = `${td.path}|${td.range}`;
        if (readSeen.has(key)) {
          duplicates.push({
            file: path.basename(td.path),
            stepIndex: s.stepIndex,
            firstStep: readSeen.get(key),
            estTokens: Math.round((s.genericInjectedEst || 0) / Math.max(1, (s.toolDetails || []).length))
          });
        } else {
          readSeen.set(key, s.stepIndex);
        }
      }
    }
  }
  if (duplicates.length > 0) {
    const estDupTok = duplicates.reduce((a, d) => a + d.estTokens, 0);
    const sampleFiles = [...new Set(duplicates.map(d => d.file))].slice(0, 3).join(', ');
    score -= Math.min(16, 8 + duplicates.length * 3);
    alerts.push({
      ruleId: 'redundant_reads',
      category: 'general',
      severity: 'medium',
      title: `${duplicates.length} re-lectura${duplicates.length > 1 ? 's' : ''} redundante${duplicates.length > 1 ? 's' : ''} de archivos`,
      detail: `Se volvió a leer el mismo archivo/rango sin cambios intermedios (${sampleFiles}).`,
      steps: duplicates.slice(0, 6).map(d => d.stepIndex),
      impactTokens: estDupTok
    });
  } else if (distinctFiles.size >= 3) {
    score += 5;
    goods.push({
      ruleId: 'redundant_reads',
      category: 'general',
      title: `Lecturas limpias sin duplicados (${distinctFiles.size} archivos)`,
      detail: 'No se re-leyó innecesariamente ningún archivo ya cargado en el contexto.',
      steps: [],
      impactTokens: 0
    });
  }

  // 4. Oversized tool outputs
  const bigSteps = llm.filter(s => (s.genericInjectedEst || 0) >= 8000);
  if (bigSteps.length > 0) {
    const bigImpact = bigSteps.reduce((a, s) => a + s.genericInjectedEst, 0);
    score -= Math.min(16, 8 + bigSteps.length * 3);
    alerts.push({
      ruleId: 'oversized_output',
      category: 'general',
      severity: 'high',
      title: `${bigSteps.length} salida${bigSteps.length > 1 ? 's' : ''} de tool gigante${bigSteps.length > 1 ? 's' : ''}`,
      detail: `Pasos que inyectaron ≥ 8k tokens estimados en una sola respuesta (pico: ~${Math.max(...bigSteps.map(s => s.genericInjectedEst)).toLocaleString('es-AR')} tok).`,
      steps: bigSteps.slice(0, 6).map(s => s.stepIndex),
      impactTokens: bigImpact
    });
  } else if (stepsWithTools.length >= 3) {
    score += 4;
    goods.push({
      ruleId: 'oversized_output',
      category: 'general',
      title: 'Salidas de tools acotadas',
      detail: 'Ninguna respuesta de herramienta superó los 8.000 tokens estimados.',
      steps: [],
      impactTokens: 0
    });
  }

  // 5. Context Growth / Session length
  const peakStep = llm.reduce((best, s) => {
    const ctx = s.inputTokens + s.cacheReadTokens;
    return ctx > (best ? best.ctx : -1) ? { stepIndex: s.stepIndex, ctx } : best;
  }, null);
  if (llmCount >= 25 || (peakStep && peakStep.ctx >= 120000)) {
    score -= 10;
    alerts.push({
      ruleId: 'context_growth',
      category: 'general',
      severity: 'medium',
      title: 'Sesión larga o contexto elevado sin compactar',
      detail: `${llmCount} pasos LLM y pico de ${(peakStep ? peakStep.ctx : 0).toLocaleString('es-AR')} tokens en un turno. Recomendable usar /compact o dividir la tarea.`,
      steps: peakStep ? [peakStep.stepIndex] : [],
      impactTokens: peakStep ? Math.round(peakStep.ctx * 0.25) : 0
    });
  } else if (llmCount >= 1 && llmCount <= 10 && detail.totalTokens < 80000) {
    score += 6;
    goods.push({
      ruleId: 'context_growth',
      category: 'general',
      title: `Sesión enfocada y acotada (${llmCount} pasos)`,
      detail: 'Se resolvió dentro de una ventana de contexto controlada.',
      steps: [],
      impactTokens: 0
    });
  }

  // 6. Net tokens per step
  if (llmCount >= 3) {
    if (avgNetPerStep >= 15000) {
      score -= 10;
      alerts.push({
        ruleId: 'tokens_per_step',
        category: 'general',
        severity: 'medium',
        title: `Consumo neto alto por turno (${avgNetPerStep.toLocaleString('es-AR')} tok/paso)`,
        detail: 'Cada paso LLM promedia más de 15k tokens netos (In+Out).',
        steps: [],
        impactTokens: Math.max(0, detail.totalTokens - llmCount * 5000)
      });
    } else if (avgNetPerStep <= 4500) {
      score += 6;
      goods.push({
        ruleId: 'tokens_per_step',
        category: 'general',
        title: `Bajo consumo neto por turno (${avgNetPerStep.toLocaleString('es-AR')} tok/paso)`,
        detail: 'Cada paso LLM mantuvo un gasto neto contenido.',
        steps: [],
        impactTokens: 0
      });
    }
  }

  // 7. Model Sizing
  const hasHeavy = (detail.models || []).some(isHeavyModel);
  const hasLight = (detail.models || []).some(m => !isHeavyModel(m));
  if (hasHeavy && !hasLight && llmCount > 0 && llmCount <= 3 && (detail.outputTokens || 0) < 1200) {
    score -= 8;
    alerts.push({
      ruleId: 'model_sizing',
      category: 'general',
      severity: 'low',
      title: 'Modelo pesado en tarea muy breve',
      detail: `Se usó ${detail.models.join(', ')} para solo ${llmCount} paso(s) y ${detail.outputTokens} tokens de salida.`,
      steps: [],
      impactTokens: 0
    });
  } else if ((hasLight && llmCount <= 8) || (hasHeavy && hasLight)) {
    score += 5;
    goods.push({
      ruleId: 'model_sizing',
      category: 'general',
      title: hasHeavy && hasLight ? 'Combinación de modelos según etapa' : 'Modelo acorde a la tarea',
      detail: `Modelos utilizados: ${(detail.models || []).join(', ') || 'n/a'}.`,
      steps: [],
      impactTokens: 0
    });
  }

  const agentTree = Array.isArray(detail.agentTree) ? detail.agentTree : [];
  const agentTotals = detail.agentTotals || null;
  const flatAgents = flattenAgentTree(agentTree);
  const totalAgentNodes = (agentTotals && typeof agentTotals.totalNodes === 'number')
    ? agentTotals.totalNodes
    : flatAgents.length;
  const isChildSession = Boolean(detail.parentSessionId);
  const delegatedTotals = (agentTotals && agentTotals.delegated) || {
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    totalWithCacheTokens: 0,
    llmSteps: 0
  };
  const consolidatedTotals = (agentTotals && agentTotals.consolidated) || {
    inputTokens: (detail.inputTokens || 0) + (delegatedTotals.inputTokens || 0),
    cacheReadTokens: (detail.cacheReadTokens || 0) + (delegatedTotals.cacheReadTokens || 0),
    outputTokens: (detail.outputTokens || 0) + (delegatedTotals.outputTokens || 0),
    totalTokens: (detail.totalTokens || 0) + (delegatedTotals.totalTokens || 0),
    totalWithCacheTokens: (detail.totalWithCacheTokens || 0) + (delegatedTotals.totalWithCacheTokens || 0),
    llmSteps: llmCount + (delegatedTotals.llmSteps || 0)
  };
  const consolidatedTotalTokens = typeof consolidatedTotals.totalTokens === 'number'
    ? consolidatedTotals.totalTokens
    : (detail.totalTokens || 0) + (delegatedTotals.totalTokens || 0);
  const consolidatedTotalWithCacheTokens = typeof consolidatedTotals.totalWithCacheTokens === 'number'
    ? consolidatedTotals.totalWithCacheTokens
    : (detail.totalWithCacheTokens || 0) + (delegatedTotals.totalWithCacheTokens || 0);
  const consolidatedInputTokens = consolidatedTotals.inputTokens || 0;
  const consolidatedCacheReadTokens = consolidatedTotals.cacheReadTokens || 0;
  const consolidatedOutputTokens = consolidatedTotals.outputTokens || 0;
  const consolidatedLlmSteps = consolidatedTotals.llmSteps || llmCount;
  const consolidatedCtx = consolidatedInputTokens + consolidatedCacheReadTokens;
  const consolidatedCacheHitPct = consolidatedCtx > 0
    ? Math.round((consolidatedCacheReadTokens / consolidatedCtx) * 100)
    : 0;
  const consolidatedAvgNetPerStep = consolidatedLlmSteps > 0
    ? Math.round(consolidatedTotalTokens / consolidatedLlmSteps)
    : 0;
  const delCtx = (delegatedTotals.inputTokens || 0) + (delegatedTotals.cacheReadTokens || 0);
  const delCacheHitPct = delCtx > 0 ? Math.round(((delegatedTotals.cacheReadTokens || 0) / delCtx) * 100) : 0;
  const delegatedSharePct = consolidatedTotalTokens > 0
    ? Math.round(((delegatedTotals.totalTokens || 0) / consolidatedTotalTokens) * 100)
    : 0;
  const maxDepth = (agentTotals && agentTotals.maxDepth) || flatAgents.reduce((m, n) => Math.max(m, n.depth || 1), 0);
  const errorAgents = flatAgents.filter(n => n.status === 'ERROR' || (typeof n.exitCode === 'number' && n.exitCode !== 0));
  const parallelAgents = flatAgents.filter(n => n.isParallel);

  const subagentSummary = {
    totalNodes: totalAgentNodes,
    subagentCount: (agentTotals && agentTotals.subagentCount) || flatAgents.filter(n => n.kind !== 'cli_worker').length,
    cliWorkerCount: (agentTotals && agentTotals.cliWorkerCount) || flatAgents.filter(n => n.kind === 'cli_worker').length,
    maxDepth,
    delegatedTotalTokens: delegatedTotals.totalTokens || 0,
    delegatedInputTokens: delegatedTotals.inputTokens || 0,
    delegatedCacheReadTokens: delegatedTotals.cacheReadTokens || 0,
    delegatedOutputTokens: delegatedTotals.outputTokens || 0,
    delegatedTotalWithCacheTokens: delegatedTotals.totalWithCacheTokens || 0,
    delegatedLlmSteps: delegatedTotals.llmSteps || 0,
    delegatedCacheHitPct: delCacheHitPct,
    delegatedSharePct,
    consolidatedTotalTokens,
    consolidatedInputTokens,
    consolidatedCacheReadTokens,
    consolidatedOutputTokens,
    consolidatedTotalWithCacheTokens,
    consolidatedLlmSteps,
    consolidatedCacheHitPct,
    consolidatedAvgNetPerStep,
    errorCount: errorAgents.length,
    parallelCount: parallelAgents.length,
    isChildSession
  };

  // SUBAGENT RULES (active whenever the session spawns subagents / workers)
  if (totalAgentNodes > 0) {
    // S1. Parallelism among top-level siblings
    const topLevelParallel = agentTree.filter(n => n.isParallel).length;
    if (topLevelParallel >= 2) {
      score += 5;
      goods.push({
        ruleId: 'subagent_parallelism',
        category: 'subagents',
        title: `Buen paralelismo de subagentes (${topLevelParallel} en paralelo)`,
        detail: `${topLevelParallel} de ${agentTree.length} subagente(s) de nivel 1 se ejecutaron en oleadas simultáneas.`,
        steps: agentTree.filter(n => n.isParallel).slice(0, 6).map(n => n.stepIndex).filter(v => v !== undefined),
        impactTokens: 0
      });
    } else if (agentTree.length >= 3 && topLevelParallel === 0) {
      score -= 8;
      alerts.push({
        ruleId: 'subagent_parallelism',
        category: 'subagents',
        severity: 'medium',
        title: `Subagentes ejecutados en serie (${agentTree.length} secuenciales)`,
        detail: 'Se lanzaron ≥ 3 subagentes hermanos de a uno en vez de agrupar tareas independientes en paralelo.',
        steps: agentTree.slice(0, 6).map(n => n.stepIndex).filter(v => v !== undefined),
        impactTokens: 0
      });
    }

    // S2. Model Sizing in subagents
    const agentsWithModel = flatAgents.filter(n => Array.isArray(n.models) && n.models.length > 0 && n.models.some(m => m && m !== 'unknown'));
    const heavySubIssues = agentsWithModel.filter(n => {
      const hasHeavySub = n.models.some(isHeavyModel);
      if (!hasHeavySub) return false;
      const isTrivial = n.hasTranscript && (n.llmSteps || 0) <= 3 && (n.outputTokens || 0) < 1200;
      const isReadRole = isReadOnlySubagent(n);
      return isTrivial || isReadRole;
    });
    if (heavySubIssues.length > 0) {
      const estHeavyTok = heavySubIssues.reduce((s, n) => s + (n.totalTokens || 0), 0);
      const sampleNames = [...new Set(heavySubIssues.map(n => n.role || n.typeName || 'subagente'))].slice(0, 3).join(', ');
      score -= 8;
      alerts.push({
        ruleId: 'subagent_model_sizing',
        category: 'subagents',
        severity: 'medium',
        title: `Modelo pesado en ${heavySubIssues.length} subagente${heavySubIssues.length > 1 ? 's' : ''} liviano${heavySubIssues.length > 1 ? 's' : ''}`,
        detail: `Se usó un modelo grande en tareas breves o de lectura/búsqueda (${sampleNames}). Considerá usar flash/liviano.`,
        steps: heavySubIssues.slice(0, 6).map(n => n.stepIndex).filter(v => v !== undefined),
        impactTokens: Math.round(estHeavyTok * 0.4)
      });
    } else if (agentsWithModel.length >= 1) {
      score += 5;
      goods.push({
        ruleId: 'subagent_model_sizing',
        category: 'subagents',
        title: `Dimensionamiento adecuado de modelos en subagentes (${agentsWithModel.length})`,
        detail: 'No se detectaron modelos pesados en subagentes de lectura/búsqueda ni en micro-tareas.',
        steps: [],
        impactTokens: 0
      });
    }

    // S3. Micro-delegation / Cold-start overhead
    const agentsWithTx = flatAgents.filter(n => n.hasTranscript);
    if (agentsWithTx.length > 0) {
      const microAgents = agentsWithTx.filter(n =>
        ((n.llmSteps || 0) <= 1 || (n.outputTokens || 0) < 250) && (n.inputTokens || 0) >= 10000
      );
      if (microAgents.length > 0) {
        const overheadTok = microAgents.reduce((s, n) => s + (n.inputTokens || 0), 0);
        const sample = [...new Set(microAgents.map(n => n.role || n.typeName || 'subagente'))].slice(0, 3).join(', ');
        score -= 8;
        alerts.push({
          ruleId: 'subagent_overhead',
          category: 'subagents',
          severity: 'medium',
          title: `Micro-delegación costosa (${microAgents.length} subagente${microAgents.length > 1 ? 's' : ''})`,
          detail: `Arranque en frío ≥ 10k input para ≤ 1 paso o < 250 tok de salida (${sample}). Conviene resolverlo directo en el padre.`,
          steps: microAgents.slice(0, 6).map(n => n.stepIndex).filter(v => v !== undefined),
          impactTokens: overheadTok
        });
      } else {
        const avgSubSteps = agentsWithTx.reduce((s, n) => s + (n.llmSteps || 0), 0) / agentsWithTx.length;
        const totalSubOut = agentsWithTx.reduce((s, n) => s + (n.outputTokens || 0), 0);
        if (avgSubSteps >= 3 || totalSubOut >= 1500) {
          score += 4;
          goods.push({
            ruleId: 'subagent_overhead',
            category: 'subagents',
            title: `Delegación con buen retorno (${avgSubSteps.toFixed(1)} pasos prom.)`,
            detail: `${agentsWithTx.length} subagente(s) realizaron trabajo sustancial aislado sin micro-delegaciones.`,
            steps: [],
            impactTokens: 0
          });
        }
      }
    }

    // S4. Cache & Consolidated cost of children
    if (delCtx > 0) {
      const highDelegatedCost = (delegatedTotals.totalTokens || 0) >= 150000
        || ((detail.totalTokens || 0) > 0 && (delegatedTotals.totalTokens || 0) > (detail.totalTokens || 0) * 3 && (delegatedTotals.totalTokens || 0) >= 40000);
      if (highDelegatedCost && delCacheHitPct < 40) {
        score -= 10;
        alerts.push({
          ruleId: 'subagent_efficiency',
          category: 'subagents',
          severity: 'high',
          title: `Costo oculto alto en subagentes (caché ${delCacheHitPct}%)`,
          detail: `Los subagentes sumaron ${(delegatedTotals.totalTokens || 0).toLocaleString('es-AR')} tok netos (total consolidado: ${consolidatedTotalTokens.toLocaleString('es-AR')}) con baja reutilización de caché.`,
          steps: [],
          impactTokens: Math.round((delegatedTotals.inputTokens || 0) * 0.45)
        });
      } else if (delCacheHitPct < 35 && (delegatedTotals.inputTokens || 0) >= 25000) {
        score -= 10;
        alerts.push({
          ruleId: 'subagent_efficiency',
          category: 'subagents',
          severity: 'medium',
          title: `Bajo aprovechamiento de caché en subagentes (${delCacheHitPct}%)`,
          detail: `Los hijos enviaron ${(delegatedTotals.inputTokens || 0).toLocaleString('es-AR')} tokens de input nuevo con poca reutilización de caché.`,
          steps: [],
          impactTokens: Math.round((delegatedTotals.inputTokens || 0) * 0.4)
        });
      } else if ((delegatedTotals.llmSteps || 0) >= 3 && delCacheHitPct >= 65) {
        score += 6;
        goods.push({
          ruleId: 'subagent_efficiency',
          category: 'subagents',
          title: `Buen aprovechamiento de caché en subagentes (${delCacheHitPct}%)`,
          detail: `${(delegatedTotals.cacheReadTokens || 0).toLocaleString('es-AR')} tokens reutilizados entre ${agentsWithTx.length} subagente(s).`,
          steps: [],
          impactTokens: delegatedTotals.cacheReadTokens || 0
        });
      }
    }

    // S5. Health, Nesting depth & Ping-Pong
    const chatterAgents = flatAgents.filter(n => (n.messageCount || 0) >= 4);
    const hasNestingIssue = maxDepth >= 3;
    const hasHealthIssue = errorAgents.length > 0 || hasNestingIssue || chatterAgents.length > 0;
    if (hasHealthIssue) {
      const reasons = [];
      let penalty = 0;
      let severity = 'medium';
      if (errorAgents.length > 0) {
        reasons.push(`${errorAgents.length} con error/fallo`);
        penalty += 6;
        severity = 'high';
      }
      if (hasNestingIssue) {
        reasons.push(`anidamiento profundo (profundidad ${maxDepth})`);
        penalty += 4;
      }
      if (chatterAgents.length > 0) {
        const maxMsg = Math.max(...chatterAgents.map(n => n.messageCount || 0));
        reasons.push(`${chatterAgents.length} con exceso de mensajes (pico ${maxMsg})`);
        penalty += 4;
      }
      score -= Math.min(14, Math.max(8, penalty));
      const issueSteps = [...errorAgents, ...chatterAgents].slice(0, 6).map(n => n.stepIndex).filter(v => v !== undefined);
      alerts.push({
        ruleId: 'subagent_health',
        category: 'subagents',
        severity,
        title: `Problemas de salud en subagentes (${reasons.join(', ')})`,
        detail: 'Revisá fallos en ejecución, cadenas de delegación profundas o prompts iniciales ambiguos que fuerzan ida y vuelta.',
        steps: issueSteps,
        impactTokens: errorAgents.reduce((s, n) => s + (n.totalTokens || 0), 0)
      });
    } else {
      const allDone = flatAgents.every(n => n.status === 'DONE');
      const maxMsg = flatAgents.reduce((m, n) => Math.max(m, n.messageCount || 0), 0);
      if (allDone && maxDepth === 1 && maxMsg <= 1) {
        score += 4;
        goods.push({
          ruleId: 'subagent_health',
          category: 'subagents',
          title: 'Subagentes saludables y delegación plana',
          detail: `Todos finalizaron en DONE, con profundidad 1 y sin ida y vuelta innecesario.`,
          steps: [],
          impactTokens: 0
        });
      }
    }
  }

  // WORKFLOW RULES (Agentes_IA) — Optional via toggle
  if (includeWorkflowRules) {
    const usedRag = (detail.skills || []).some(sk => sk.name === 'rag-json');
    if (usedRag) {
      score += 7;
      goods.push({
        ruleId: 'wf_rag_json',
        category: 'workflow',
        title: 'Uso de skill rag-json (Agentes_IA)',
        detail: 'Localización de código mediante búsqueda semántica en lugar de escaneo masivo.',
        steps: [],
        impactTokens: 0
      });
    }

    const mapReadSteps = [];
    let usedSubagent = totalAgentNodes > 0;
    for (const s of llm) {
      for (const td of s.toolDetails || []) {
        if (td.isSubagent) usedSubagent = true;
        if (td.isRead && /project_map\.json/i.test(td.path || '')) {
          mapReadSteps.push(s.stepIndex);
        }
      }
    }
    if (mapReadSteps.length > 0) {
      score -= 15;
      alerts.push({
        ruleId: 'wf_project_map',
        category: 'workflow',
        severity: 'high',
        title: 'Lectura directa de project_map.json (Agentes_IA)',
        detail: 'Se abrió project_map.json directamente en vez de consultarlo vía rag-json.',
        steps: mapReadSteps.slice(0, 5),
        impactTokens: 12000 * mapReadSteps.length
      });
    }
    if (usedSubagent) {
      const heavyDelegationOverhead = (delegatedTotals.totalTokens || 0) >= 150000
        && (detail.totalTokens || 0) > 0
        && (delegatedTotals.totalTokens || 0) > (detail.totalTokens || 0) * 2;
      if (heavyDelegationOverhead) {
        score -= 4;
        alerts.push({
          ruleId: 'wf_subagents',
          category: 'workflow',
          severity: 'medium',
          title: `Delegación con alto consumo consolidado (Agentes_IA)`,
          detail: `Los subagentes sumaron ${(delegatedTotals.totalTokens || 0).toLocaleString('es-AR')} tok (${delegatedSharePct}% del total consolidado de ${consolidatedTotalTokens.toLocaleString('es-AR')} tok). Verificá si la tarea justificaba delegar.`,
          steps: [],
          impactTokens: Math.max(0, (delegatedTotals.totalTokens || 0) - (detail.totalTokens || 0))
        });
      } else {
        score += 6;
        goods.push({
          ruleId: 'wf_subagents',
          category: 'workflow',
          title: 'Delegación a subagentes / workflows (Agentes_IA)',
          detail: `Se aisló parte del trabajo en contextos separados (consolidado: ${consolidatedTotalTokens.toLocaleString('es-AR')} tok).`,
          steps: [],
          impactTokens: 0
        });
      }
    } else if (llmCount >= 18 && !isChildSession) {
      score -= 8;
      alerts.push({
        ruleId: 'wf_subagents',
        category: 'workflow',
        severity: 'low',
        title: `Sesión extensa (${llmCount} pasos) sin subagentes (Agentes_IA)`,
        detail: 'Considerá delegar exploración o bloques independientes a subagentes para mantener bajo el contexto.',
        steps: [],
        impactTokens: 0
      });
    }
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = score >= 88 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 45 ? 'D' : 'F';
  const status = score >= 75 ? 'good' : score >= 55 ? 'warn' : 'bad';

  return {
    score,
    grade,
    status,
    cacheHitPct,
    avgNetPerStep,
    consolidatedCacheHitPct,
    consolidatedAvgNetPerStep,
    consolidatedTotalTokens,
    consolidatedTotalWithCacheTokens,
    consolidatedLlmSteps,
    peakStepContext: peakStep ? peakStep.ctx : 0,
    subagentSummary,
    goods,
    alerts
  };
}

function buildCompareVerdict(detailA, diagA, detailB, diagB) {
  const ssA = diagA.subagentSummary || {};
  const ssB = diagB.subagentSummary || {};
  const consA = ssA.consolidatedTotalTokens ?? detailA.totalTokens;
  const consB = ssB.consolidatedTotalTokens ?? detailB.totalTokens;
  const delA = ssA.delegatedTotalTokens || 0;
  const delB = ssB.delegatedTotalTokens || 0;
  const nodesA = ssA.totalNodes || 0;
  const nodesB = ssB.totalNodes || 0;
  const usesConsolidated = delA > 0 || delB > 0;

  const diffOwn = detailA.totalTokens - detailB.totalTokens;
  const pctDiffOwn = detailB.totalTokens > 0
    ? Math.round((diffOwn / detailB.totalTokens) * 100)
    : (detailA.totalTokens > 0 ? 100 : 0);

  const effA = usesConsolidated ? consA : detailA.totalTokens;
  const effB = usesConsolidated ? consB : detailB.totalTokens;
  const diffNet = effA - effB;
  const pctDiff = effB > 0 ? Math.round((diffNet / effB) * 100) : (effA > 0 ? 100 : 0);
  const scopeLabel = usesConsolidated ? 'tokens netos consolidados (principal + subagentes)' : 'tokens netos (In + Out)';

  let headline;
  if (Math.abs(pctDiff) < 5) {
    headline = `Ambas sesiones tuvieron un consumo de ${scopeLabel} muy similar.`;
  } else if (diffNet < 0) {
    headline = `Sesión A consumió ${Math.abs(pctDiff)}% menos ${scopeLabel} que Sesión B (ahorro de ${Math.abs(diffNet).toLocaleString('es-AR')} tokens).`;
  } else {
    headline = `Sesión A consumió ${pctDiff}% más ${scopeLabel} que Sesión B (+${diffNet.toLocaleString('es-AR')} tokens).`;
  }

  const reasons = [];

  // 0. Prioritize Subagents flipped verdict (parent looks cheaper, consolidated is higher)
  const subagentsFlipped = usesConsolidated
    && ((diffOwn < 0 && consA > consB) || (diffOwn > 0 && consA < consB));
  if (subagentsFlipped) {
    const cheaperParent = diffOwn < 0 ? 'A' : 'B';
    const higherCons = consA > consB ? 'A' : 'B';
    reasons.push({
      tag: 'Subagentes',
      text: `El agente principal de ${cheaperParent} fue más liviano (${detailA.totalTokens.toLocaleString('es-AR')} vs ${detailB.totalTokens.toLocaleString('es-AR')} tok), pero al sumar subagentes ${higherCons} consumió más (${consA.toLocaleString('es-AR')} vs ${consB.toLocaleString('es-AR')} tok consolidados).`
    });
  } else if (usesConsolidated && Math.abs(delA - delB) >= 10000) {
    reasons.push({
      tag: 'Subagentes',
      text: `Delegado en subagentes: A ${delA.toLocaleString('es-AR')} tok (${nodesA} nodo${nodesA === 1 ? '' : 's'}) vs B ${delB.toLocaleString('es-AR')} tok (${nodesB} nodo${nodesB === 1 ? '' : 's'}). Padre: ${detailA.totalTokens.toLocaleString('es-AR')} vs ${detailB.totalTokens.toLocaleString('es-AR')} tok.`
    });
  }

  // 1. Steps difference (consolidated when subagents exist)
  const stepsA = usesConsolidated ? (ssA.consolidatedLlmSteps ?? detailA.llmSteps) : detailA.llmSteps;
  const stepsB = usesConsolidated ? (ssB.consolidatedLlmSteps ?? detailB.llmSteps) : detailB.llmSteps;
  const stepDiff = stepsA - stepsB;
  if (Math.abs(stepDiff) >= 2) {
    const stepScope = usesConsolidated ? ' pasos LLM totales' : ' pasos LLM';
    reasons.push({
      tag: 'Turnos LLM',
      text: stepDiff < 0
        ? `A necesitó ${Math.abs(stepDiff)}${stepScope} menos (${stepsA} vs ${stepsB}), reduciendo el reenvío de contexto.`
        : `A ejecutó ${stepDiff}${stepScope} más que B (${stepsA} vs ${stepsB}), multiplicando el volumen acumulado.`
    });
  }

  // 2. Cache hit difference (consolidated when subagents exist)
  const cacheA = usesConsolidated ? (ssA.consolidatedCacheHitPct ?? diagA.cacheHitPct) : diagA.cacheHitPct;
  const cacheB = usesConsolidated ? (ssB.consolidatedCacheHitPct ?? diagB.cacheHitPct) : diagB.cacheHitPct;
  const cacheDiff = cacheA - cacheB;
  if (Math.abs(cacheDiff) >= 8) {
    reasons.push({
      tag: 'Caché',
      text: cacheDiff > 0
        ? `A aprovechó mejor el caché${usesConsolidated ? ' consolidado' : ''} (+${cacheDiff} pts: ${cacheA}% vs ${cacheB}%), pagando menos input nuevo.`
        : `B aprovechó mejor el caché${usesConsolidated ? ' consolidado' : ''} (${cacheB}% vs ${cacheA}% en A), reduciendo su input neto.`
    });
  }

  // 3. Net tokens per step (consolidated when subagents exist)
  const avgA = usesConsolidated ? (ssA.consolidatedAvgNetPerStep ?? diagA.avgNetPerStep) : diagA.avgNetPerStep;
  const avgB = usesConsolidated ? (ssB.consolidatedAvgNetPerStep ?? diagB.avgNetPerStep) : diagB.avgNetPerStep;
  const perStepDiff = avgA - avgB;
  if (Math.abs(perStepDiff) >= 1500 && reasons.length < 3) {
    reasons.push({
      tag: 'Tokens / paso',
      text: perStepDiff < 0
        ? `Cada turno${usesConsolidated ? ' consolidado' : ''} de A promedió ${avgA.toLocaleString('es-AR')} tok frente a ${avgB.toLocaleString('es-AR')} tok en B.`
        : `Cada turno${usesConsolidated ? ' consolidado' : ''} de A fue más pesado (${avgA.toLocaleString('es-AR')} vs ${avgB.toLocaleString('es-AR')} tok/paso en B).`
    });
  }

  // 4. Alerts difference
  if (diagA.alerts.length !== diagB.alerts.length && reasons.length < 3) {
    const cleaner = diagA.alerts.length < diagB.alerts.length ? 'A' : 'B';
    const noisier = cleaner === 'A' ? 'B' : 'A';
    const cleanCnt = Math.min(diagA.alerts.length, diagB.alerts.length);
    const noisyCnt = Math.max(diagA.alerts.length, diagB.alerts.length);
    reasons.push({
      tag: 'Prácticas',
      text: `Sesión ${cleaner} registró menos alertas de malas prácticas (${cleanCnt} vs ${noisyCnt} en ${noisier}).`
    });
  }

  if (reasons.length === 0) {
    reasons.push({
      tag: 'Perfil parejo',
      text: 'No se detectaron brechas estructurales grandes en pasos, tasa de caché ni peso promedio por turno.'
    });
  }

  return {
    headline,
    diffNet,
    pctDiff,
    diffOwn,
    pctDiffOwn,
    usesConsolidated,
    subagentsFlipped,
    reasons: reasons.slice(0, 3)
  };
}

function buildComparePayload(idA, idB, { includeWorkflowRules = true } = {}) {
  const detailA = getSessionDetail(idA);
  const detailB = getSessionDetail(idB);
  if (!detailA || !detailB) return null;

  const diagA = analyzeSessionPractices(detailA, { includeWorkflowRules });
  const diagB = analyzeSessionPractices(detailB, { includeWorkflowRules });

  const ssA = diagA.subagentSummary || {};
  const ssB = diagB.subagentSummary || {};
  const delA = ssA.delegatedTotalTokens || 0;
  const delB = ssB.delegatedTotalTokens || 0;
  const hasSubagents = delA > 0 || delB > 0;

  const consTokA = ssA.consolidatedTotalTokens ?? detailA.totalTokens;
  const consTokB = ssB.consolidatedTotalTokens ?? detailB.totalTokens;
  const consCacheTokA = ssA.consolidatedTotalWithCacheTokens ?? detailA.totalWithCacheTokens;
  const consCacheTokB = ssB.consolidatedTotalWithCacheTokens ?? detailB.totalWithCacheTokens;
  const consCachePctA = ssA.consolidatedCacheHitPct ?? diagA.cacheHitPct;
  const consCachePctB = ssB.consolidatedCacheHitPct ?? diagB.cacheHitPct;
  const consStepsA = ssA.consolidatedLlmSteps ?? detailA.llmSteps;
  const consStepsB = ssB.consolidatedLlmSteps ?? detailB.llmSteps;
  const consAvgA = ssA.consolidatedAvgNetPerStep ?? diagA.avgNetPerStep;
  const consAvgB = ssB.consolidatedAvgNetPerStep ?? diagB.avgNetPerStep;

  const pct = (a, b) => (b > 0 ? Math.round(((a - b) / b) * 100) : (a > 0 ? 100 : 0));

  const metrics = {
    totalTokens: {
      a: consTokA,
      b: consTokB,
      diff: consTokA - consTokB,
      pct: pct(consTokA, consTokB),
      ownA: detailA.totalTokens,
      ownB: detailB.totalTokens,
      delA,
      delB
    },
    totalWithCacheTokens: {
      a: consCacheTokA,
      b: consCacheTokB,
      diff: consCacheTokA - consCacheTokB,
      pct: pct(consCacheTokA, consCacheTokB),
      ownA: detailA.totalWithCacheTokens,
      ownB: detailB.totalWithCacheTokens,
      delA: ssA.delegatedTotalWithCacheTokens || 0,
      delB: ssB.delegatedTotalWithCacheTokens || 0
    },
    cacheHitPct: {
      a: consCachePctA,
      b: consCachePctB,
      diff: consCachePctA - consCachePctB,
      ownA: diagA.cacheHitPct,
      ownB: diagB.cacheHitPct,
      delA: ssA.delegatedCacheHitPct || 0,
      delB: ssB.delegatedCacheHitPct || 0
    },
    llmSteps: {
      a: consStepsA,
      b: consStepsB,
      diff: consStepsA - consStepsB,
      pct: pct(consStepsA, consStepsB),
      ownA: detailA.llmSteps,
      ownB: detailB.llmSteps,
      delA: ssA.delegatedLlmSteps || 0,
      delB: ssB.delegatedLlmSteps || 0
    },
    avgNetPerStep: {
      a: consAvgA,
      b: consAvgB,
      diff: consAvgA - consAvgB,
      pct: pct(consAvgA, consAvgB),
      ownA: diagA.avgNetPerStep,
      ownB: diagB.avgNetPerStep
    },
    delegatedTokens: {
      a: delA,
      b: delB,
      diff: delA - delB,
      pct: pct(delA, delB)
    },
    durationMs: { a: detailA.durationMs, b: detailB.durationMs, diff: detailA.durationMs - detailB.durationMs, pct: pct(detailA.durationMs, detailB.durationMs) }
  };

  // Diff tools
  const toolsMap = new Map();
  for (const t of detailA.tools || []) {
    toolsMap.set(t.name, { name: t.name, callsA: t.calls, tokensA: t.allocatedTokens, callsB: 0, tokensB: 0 });
  }
  for (const t of detailB.tools || []) {
    const cur = toolsMap.get(t.name) || { name: t.name, callsA: 0, tokensA: 0, callsB: 0, tokensB: 0 };
    cur.callsB = t.calls;
    cur.tokensB = t.allocatedTokens;
    toolsMap.set(t.name, cur);
  }
  const toolsDiff = Array.from(toolsMap.values())
    .map(r => ({ ...r, diffTokens: r.tokensA - r.tokensB, status: r.callsA > 0 && r.callsB > 0 ? 'both' : r.callsA > 0 ? 'onlyA' : 'onlyB' }))
    .sort((x, y) => Math.max(y.tokensA, y.tokensB) - Math.max(x.tokensA, x.tokensB));

  // Diff skills
  const skillsMap = new Map();
  for (const s of detailA.skills || []) {
    skillsMap.set(s.name, { name: s.name, callsA: s.calls, tokensA: s.allocatedTokens, callsB: 0, tokensB: 0 });
  }
  for (const s of detailB.skills || []) {
    const cur = skillsMap.get(s.name) || { name: s.name, callsA: 0, tokensA: 0, callsB: 0, tokensB: 0 };
    cur.callsB = s.calls;
    cur.tokensB = s.allocatedTokens;
    skillsMap.set(s.name, cur);
  }
  const skillsDiff = Array.from(skillsMap.values())
    .map(r => ({ ...r, diffTokens: r.tokensA - r.tokensB, status: r.callsA > 0 && r.callsB > 0 ? 'both' : r.callsA > 0 ? 'onlyA' : 'onlyB' }))
    .sort((x, y) => Math.max(y.tokensA, y.tokensB) - Math.max(x.tokensA, x.tokensB));

  // Diff models
  const modelsMap = new Map();
  for (const m of detailA.modelBreakdown || []) {
    modelsMap.set(m.id, { id: m.id, stepsA: m.llmSteps, tokensA: m.totalTokens, withCacheA: m.totalWithCacheTokens, stepsB: 0, tokensB: 0, withCacheB: 0 });
  }
  for (const m of detailB.modelBreakdown || []) {
    const cur = modelsMap.get(m.id) || { id: m.id, stepsA: 0, tokensA: 0, withCacheA: 0, stepsB: 0, tokensB: 0, withCacheB: 0 };
    cur.stepsB = m.llmSteps;
    cur.tokensB = m.totalTokens;
    cur.withCacheB = m.totalWithCacheTokens;
    modelsMap.set(m.id, cur);
  }
  const modelsDiff = Array.from(modelsMap.values())
    .sort((x, y) => Math.max(y.tokensA, y.tokensB) - Math.max(x.tokensA, x.tokensB));

  const slimCurve = (d) => (d.steps || [])
    .filter(s => s.type === 'PLANNER_RESPONSE')
    .map((s, idx) => ({
      turn: idx + 1,
      stepIndex: s.stepIndex,
      model: s.model,
      inputTokens: s.inputTokens,
      cacheReadTokens: s.cacheReadTokens,
      outputTokens: s.outputTokens,
      stepTotal: s.inputTokens + s.outputTokens,
      stepWithCache: s.inputTokens + s.cacheReadTokens + s.outputTokens,
      cumulativeTotal: s.cumulativeTotal,
      cumulativeWithCache: s.cumulativeWithCache,
      toolCalls: s.toolCalls
    }));

  const slimMeta = (d, dg) => ({
    id: d.id,
    firstPrompt: d.firstPrompt,
    updatedAt: d.updatedAt,
    durationMs: d.durationMs,
    models: d.models,
    inputTokens: d.inputTokens,
    cacheReadTokens: d.cacheReadTokens,
    outputTokens: d.outputTokens,
    totalTokens: d.totalTokens,
    totalWithCacheTokens: d.totalWithCacheTokens,
    llmSteps: d.llmSteps,
    totalSteps: d.totalSteps,
    subagents: dg ? dg.subagentSummary : null
  });

  return {
    includeWorkflowRules,
    a: { meta: slimMeta(detailA, diagA), diagnostics: diagA, curve: slimCurve(detailA) },
    b: { meta: slimMeta(detailB, diagB), diagnostics: diagB, curve: slimCurve(detailB) },
    diff: {
      hasSubagents,
      metrics,
      toolsDiff,
      skillsDiff,
      modelsDiff,
      verdict: buildCompareVerdict(detailA, diagA, detailB, diagB)
    },
    rulesGuide: PRACTICE_RULES_GUIDE
  };
}

function serveStatic(reqPath, res) {
  const cleanPath = (reqPath === '/' || reqPath === '/agy-tokens-v2.html') ? '/index.html' : reqPath;
  const safePath = path.normalize(cleanPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);

  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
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

  if (req.method === 'GET' && url.pathname === '/api/models') {
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const data = await fetchAvailableModels(refresh);
    return sendJson(res, 200, data);
  }

  if (req.method === 'GET' && url.pathname === '/api/dashboard') {
    const rawLimit = (url.searchParams.get('limit') || 'all').toLowerCase();
    const limit = rawLimit === 'all' || rawLimit === '0'
      ? 0
      : Math.min(2000, Math.max(5, Number(rawLimit) || 0));
    const rawGran = url.searchParams.get('granularity');
    const granularity = rawGran === 'day' ? 'day' : rawGran === 'week' ? 'week' : 'month';
    const day = url.searchParams.get('day') || '';
    const from = url.searchParams.get('from') || '';
    const to = url.searchParams.get('to') || '';
    const showAll = url.searchParams.get('showAll') === '1';
    const refreshModels = url.searchParams.get('refreshModels') === '1';
    const data = await buildDashboard({ limit, granularity, day, from, to, showAll, refreshModels });
    return sendJson(res, 200, data);
  }

  if (req.method === 'GET' && url.pathname === '/api/sessions') {
    const rawLimit = (url.searchParams.get('limit') || '200').toLowerCase();
    const limit = rawLimit === 'all' || rawLimit === '0'
      ? 0
      : Math.min(1000, Math.max(5, Number(rawLimit) || 200));
    const { sessions, totalAvailableSessions } = await listSessions(limit);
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

  if (req.method === 'GET' && url.pathname === '/api/compare') {
    const idA = url.searchParams.get('a') || '';
    const idB = url.searchParams.get('b') || '';
    const includeWorkflowRules = url.searchParams.get('workflow') !== '0';
    if (!idA || !idB) {
      return sendJson(res, 400, { error: 'Se requieren los parámetros a y b' });
    }
    const payload = buildComparePayload(idA, idB, { includeWorkflowRules });
    if (!payload) {
      return sendJson(res, 404, { error: 'Alguna de las sesiones no fue encontrada' });
    }
    return sendJson(res, 200, payload);
  }

  if (req.method === 'POST' && url.pathname === '/api/compare-ask') {
    try {
      const body = await readJsonBody(req);
      const idA = String(body.idA || '').trim();
      const idB = String(body.idB || idA).trim();
      const isSingle = body.mode === 'single' || !body.idB || idA === idB;
      const extraQuestion = String(body.prompt || '').trim();
      const includeWorkflowRules = body.includeWorkflowRules !== false;
      const cmp = buildComparePayload(idA, idB, { includeWorkflowRules });
      if (!cmp) {
        return sendJson(res, 404, { error: isSingle ? 'Sesión no encontrada para analizar' : 'Sesiones no encontradas para comparar' });
      }
      const fmtSide = (label, side) => {
        const m = side.meta;
        const dg = side.diagnostics;
        const alertsTxt = dg.alerts.map(a => a.title).join('; ') || 'ninguna';
        const goodsTxt = dg.goods.map(g => g.title).join('; ') || 'ninguna';
        const ss = dg.subagentSummary;
        const hasSub = ss && ss.totalNodes > 0;
        const metricsLine = hasSub
          ? `  pasos_llm_total=${ss.consolidatedLlmSteps} (padre=${m.llmSteps} + sub=${ss.delegatedLlmSteps}) | In+Out_total=${ss.consolidatedTotalTokens} (padre=${m.totalTokens} + sub=${ss.delegatedTotalTokens}) | c/Caché_total=${ss.consolidatedTotalWithCacheTokens} | cache_hit_total=${ss.consolidatedCacheHitPct}% (padre=${dg.cacheHitPct}%, sub=${ss.delegatedCacheHitPct}%) | tok/paso_total=${ss.consolidatedAvgNetPerStep}`
          : `  pasos_llm=${m.llmSteps} | In+Out=${m.totalTokens} | c/Caché=${m.totalWithCacheTokens} | cache_hit=${dg.cacheHitPct}% | tok/paso=${dg.avgNetPerStep}`;
        const subLine = ss && (ss.totalNodes > 0 || ss.isChildSession)
          ? `\n  subagentes: ${ss.isChildSession ? 'sesión hija | ' : ''}${ss.totalNodes} nodo(s), prof=${ss.maxDepth}, delegados=${ss.delegatedTotalTokens} tok (${ss.delegatedSharePct ?? 0}% del total, caché=${ss.delegatedCacheHitPct}%), consolidado=${ss.consolidatedTotalTokens} tok, errores=${ss.errorCount}`
          : '';
        return [
          `${label}: ID=${m.id.slice(0, 8)} | score=${dg.score}/100 (${dg.grade}) | modelos=${m.models.join(',') || 'n/a'}`,
          `${metricsLine}${subLine}`,
          `  primer_prompt="${m.firstPrompt.slice(0, 150)}"`,
          `  buenas_practicas=[${goodsTxt}]`,
          `  alertas=[${alertsTxt}]`
        ].join('\n');
      };
      const finalPrompt = isSingle
        ? [
            'Actuá como especialista en optimización de consumo de tokens en agentes IA. Respondé en español, conciso y accionable (sin leer archivos extra):',
            fmtSide('SESIÓN ACTUAL', cmp.a),
            extraQuestion
              ? `Pregunta puntual del usuario: ${extraQuestion}`
              : 'Analizá esta sesión: 1) evaluación general de eficiencia de tokens, 2) qué buenas prácticas mantener, 3) qué 2-3 cambios concretos evitarían las alertas o mejorarían el puntaje.'
          ].join('\n')
        : (() => {
            const topToolsDiff = cmp.diff.toolsDiff.slice(0, 6)
              .map(t => `${t.name}(A:${t.callsA}/${t.tokensA} vs B:${t.callsB}/${t.tokensB})`)
              .join(', ');
            return [
              'Actuá como especialista en optimización de consumo de tokens en agentes IA. Respondé en español, conciso y accionable (sin leer archivos extra):',
              fmtSide('SESIÓN A', cmp.a),
              fmtSide('SESIÓN B', cmp.b),
              `DIFF TOOLS: ${topToolsDiff || 'n/a'}`,
              `VEREDICTO HEURÍSTICO: ${cmp.diff.verdict.headline}`,
              extraQuestion
                ? `Pregunta puntual del usuario: ${extraQuestion}`
                : 'Compara ambas sesiones: 1) qué explicó la diferencia de consumo, 2) qué buenas prácticas replicar, 3) qué 2-3 cambios concretos evitarían las malas prácticas detectadas.'
            ].join('\n');
          })();

      const result = await runAgyLight(finalPrompt);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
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
  console.log(`Monitor agy tokens activo en http://${HOST}:${PORT}/`);
  console.log(`Leyendo sesiones reales desde: ${BRAIN_DIR}`);
  console.log(`Modelo liviano configurado: ${LIGHT_MODEL}`);
  if (AGY_BRIDGE_URL) {
    console.log(`Puente agy configurado en: ${AGY_BRIDGE_URL}`);
    console.log('Para habilitar el puente a la sesión de agy, ejecutá en el host: node monitor-tokens/agy-bridge.js');
  }
});
