// Motor determinista de eficiencia, tokens, punto de quiebre y aprendizaje agéntico
(function (root) {
  'use strict';

  const DATA = (typeof module !== 'undefined' && module.exports)
    ? require('./efficiency-data.js')
    : root.EFF_DATA;

  const KB_TO_TOKENS = 115; // Calibrado a project-mapper-simple/SKILL.md: 40KB ~= 4.600 tokens
  const HARD_STOP_FILES = 150;
  const HARD_STOP_KB = 40;

  const PHASE_DEFS = [
    { id: 'preload', label: '1. Pre-carga y Memoria', color: '#6ea8fe' },
    { id: 'discovery', label: '2. Descubrimiento', color: '#22d3ee' },
    { id: 'planning', label: '3. Planificación', color: '#c084fc' },
    { id: 'execution', label: '4. Ejecución / Workers', color: '#4ade80' },
    { id: 'verify_git', label: '5. Verifier & Git', color: '#fbbf24' },
    { id: 'learning', label: '6. Aprendizajes', color: '#f472b6' }
  ];

  function calcCost(tierKey, inTok, outTok) {
    const t = DATA.MODEL_TIERS[tierKey] || DATA.MODEL_TIERS['hydrogen-medium'];
    const c = (inTok / 1000) * t.costPer1kIn + (outTok / 1000) * t.costPer1kOut;
    return Number(c.toFixed(4));
  }

  function calcLatency(tierKey, inTok, outTok, parallelFactor) {
    const t = DATA.MODEL_TIERS[tierKey] || DATA.MODEL_TIERS['hydrogen-medium'];
    const base = 1.2 + (inTok / 2400) * 0.8 + (outTok / 350) * 2.1;
    const sec = (base * t.speedFactor) / Math.max(1, parallelFactor || 1);
    return Number(sec.toFixed(1));
  }

  function makeStep(phaseId, opts) {
    const def = PHASE_DEFS.find(p => p.id === phaseId);
    const inTok = Math.max(0, Math.round(opts.inputTokens || 0));
    const outTok = Math.max(0, Math.round(opts.outputTokens || 0));
    const embedTok = Math.max(0, Math.round(opts.embedTokens || 0));
    const totalTokens = inTok + outTok + embedTok;
    const tier = opts.modelTier || 'hydrogen-medium';
    const embedCost = embedTok > 0 ? calcCost('embed', embedTok, 0) : 0;
    const llmCost = calcCost(tier, inTok, outTok);
    const costUnits = Number((llmCost + embedCost).toFixed(4));
    const latencySec = opts.latencySec !== undefined
      ? Number(opts.latencySec.toFixed(1))
      : (totalTokens === 0 ? 0 : calcLatency(tier, inTok, outTok, opts.parallelFactor || 1));

    return {
      phaseId,
      phaseLabel: def ? def.label : phaseId,
      color: def ? def.color : '#6ea8fe',
      actor: opts.actor || 'agent',
      modelTier: tier,
      modelLabel: (DATA.MODEL_TIERS[tier] || {}).label || tier,
      inputTokens: inTok,
      outputTokens: outTok,
      embedTokens: embedTok,
      totalTokens,
      costUnits,
      latencySec,
      status: opts.status || 'OK',
      summary: opts.summary || '',
      formula: opts.formula || '',
      meta: opts.meta || {}
    };
  }

  function evaluateDiscovery(request, envParams, strategy) {
    const files = Math.max(1, Number(envParams.repoFiles) || 45);
    const mapKb = Math.max(1, Number(envParams.mapSizeKb) || 14);
    const isOrch = strategy.orchestration !== 'single-agent';
    const actor = isOrch ? 'planner' : 'default';
    const tier = isOrch ? 'inherit' : 'hydrogen-medium';

    if (strategy.discovery === 'direct') {
      if (request.knownExactFile) {
        const inTok = 420 + Math.round(request.avgFileLines * 2.2);
        const outTok = 90;
        return {
          hardStop: false,
          step: makeStep('discovery', {
            actor,
            modelTier: tier,
            inputTokens: inTok,
            outputTokens: outTok,
            summary: 'Archivo conocido: read_file directo sin mapa ni búsqueda.',
            formula: `420 base + ${request.avgFileLines} líneas × 2.2 = ${inTok} in + ${outTok} out`
          })
        };
      }
      const wrongReads = request.conceptualQuery
        ? Math.min(10, Math.max(4, Math.round(Math.log2(files) * 1.25)))
        : Math.min(6, Math.max(2, Math.round(Math.log2(files) * 0.75)));
      const grepNoise = Math.round(files * 14);
      const inTok = grepNoise + wrongReads * Math.round(request.avgFileLines * 2.1);
      const outTok = 180 + wrongReads * 45;
      return {
        hardStop: false,
        step: makeStep('discovery', {
          actor,
          modelTier: tier,
          inputTokens: inTok,
          outputTokens: outTok,
          status: wrongReads >= 6 ? 'WARN' : 'OK',
          summary: `Búsqueda manual grep + ${wrongReads} lecturas exploratorias (sin índice semántico).`,
          formula: `grep (${files}×14=${grepNoise}) + ${wrongReads} archivos leídos a ciegas + ${outTok} out`
        })
      };
    }

    if (strategy.discovery === 'mapper-full') {
      const mapTokens = Math.round(mapKb * KB_TO_TOKENS);
      const exceeds = files > HARD_STOP_FILES || mapKb > HARD_STOP_KB;
      if (isOrch && exceeds) {
        return {
          hardStop: true,
          potentialTokens: mapTokens + 240,
          step: makeStep('discovery', {
            actor,
            modelTier: tier,
            inputTokens: 320,
            outputTokens: 95,
            status: 'BLOCKED',
            summary: `🚫 HARD STOP (planner.md): ${files} archivos / ${mapKb} KB excede límite ${HARD_STOP_FILES} / ${HARD_STOP_KB} KB sin rag-json.`,
            formula: `Umbral superado (${files}>150 o ${mapKb}>40KB). Evita volcar ${mapTokens} tokens; aborta con BLOCKED.`,
            meta: { avoidedMapTokens: mapTokens }
          })
        };
      }
      const inTok = mapTokens + 320;
      const outTok = 180;
      return {
        hardStop: false,
        step: makeStep('discovery', {
          actor,
          modelTier: tier,
          inputTokens: inTok,
          outputTokens: outTok,
          status: exceeds ? 'WARN' : 'OK',
          summary: exceeds
            ? `⚠ Mapa completo (${mapKb} KB) saturando contexto en agente único.`
            : `Inyecta project_map.json completo (${files} archivos, ${mapKb} KB).`,
          formula: `${mapKb} KB × ${KB_TO_TOKENS} tok/KB (${mapTokens}) + 320 prompt + ${outTok} out`
        })
      };
    }

    if (strategy.discovery === 'mapper-light') {
      const lightKb = Math.max(4, Math.round(mapKb * 0.35));
      const mapTokens = Math.round(lightKb * KB_TO_TOKENS);
      const exceeds = files > HARD_STOP_FILES || lightKb > HARD_STOP_KB;
      if (isOrch && exceeds) {
        return {
          hardStop: true,
          potentialTokens: mapTokens + 240,
          step: makeStep('discovery', {
            actor,
            modelTier: tier,
            inputTokens: 310,
            outputTokens: 90,
            status: 'BLOCKED',
            summary: `🚫 HARD STOP (planner.md): ${files} archivos excede ${HARD_STOP_FILES} incluso con --light (${lightKb} KB).`,
            formula: `files=${files} > 150: planner.md exige rag-json; aborta antes de planificar.`,
            meta: { avoidedMapTokens: mapTokens }
          })
        };
      }
      const inTok = mapTokens + 290;
      const outTok = 165;
      return {
        hardStop: false,
        step: makeStep('discovery', {
          actor,
          modelTier: tier,
          inputTokens: inTok,
          outputTokens: outTok,
          status: exceeds ? 'WARN' : 'OK',
          summary: `Usa project-mapper-simple --light (${lightKb} KB efectivos, -65%).`,
          formula: `${lightKb} KB × ${KB_TO_TOKENS} tok/KB (${mapTokens}) + 290 prompt + ${outTok} out`
        })
      };
    }

    if (strategy.discovery === 'project-mapper-inject') {
      const selectionNoise = files > 200 ? Math.round((files - 200) * 3.5) : 0;
      const inTok = 650 + request.filesToTouch * 280 + selectionNoise;
      const outTok = 190;
      return {
        hardStop: false,
        step: makeStep('discovery', {
          actor,
          modelTier: tier,
          inputTokens: inTok,
          outputTokens: outTok,
          summary: `project-mapper compress + inject_relevant.py → context_task.json (${request.filesToTouch} targets).`,
          formula: `650 base + ${request.filesToTouch}×280 targets + ${selectionNoise} ruido (>200 arch.) + ${outTok} out`
        })
      };
    }

    // rag-json
    const topK = Math.min(6, Math.max(3, request.filesToTouch));
    const wrapperOverhead = request.knownExactFile ? 380 : 210;
    const ragLinesTokens = topK * 55;
    const inTok = wrapperOverhead + ragLinesTokens;
    const outTok = 120;
    const embedTokens = envParams.ragIndexed ? 160 : 160 + files * 45;
    return {
      hardStop: false,
      step: makeStep('discovery', {
        actor,
        modelTier: tier,
        inputTokens: inTok,
        outputTokens: outTok,
        embedTokens,
        summary: request.knownExactFile
          ? `rag-json usado en archivo ya conocido (overhead de tool-call + wrapper rag.sh).`
          : `rag-json --rag top-${topK} (1 línea/archivo, sin cargar project_map.json al LLM).`,
        formula: `${wrapperOverhead} wrapper + ${topK}×55 líneas RAG + ${outTok} out | Embed: ${embedTokens} tok (${envParams.ragIndexed ? 'cache Qdrant' : 'reindex inicial'})`
      })
    };
  }

  function evaluateLearningStep(request, envParams, strategy) {
    const sig = request.learningSignal;
    const warm = !!envParams.warmMemory;
    const isVerbose = strategy.learning === 'naive-verbose';
    const isOff = strategy.learning === 'off';

    if (isOff) {
      return {
        decision: 'NO_APLICA',
        badge: 'DESACTIVADO',
        command: null,
        filesAffected: [],
        diffPreview: '_Política "Sin aprendizaje": no se consultó ni se registró en .agents/rules/LEARNINGS.md._',
        writeTokens: 0,
        futureSavingsPerSession: 0,
        step: makeStep('learning', {
          actor: 'ninguno',
          modelTier: 'script',
          inputTokens: 0,
          outputTokens: 0,
          summary: 'Sin registro ni reutilización de aprendizajes.',
          formula: '0 tokens (política off)'
        })
      };
    }

    if (isVerbose) {
      const writeIn = 950;
      const writeOut = 520;
      const bloatMsg = sig
        ? `Reescribe manualmente DESIGN.md/AGENTS.md con explicación extensa (${sig.category}).`
        : 'Anota trivialidad del botón "Enviar" como regla global always_on (ruido).';
      return {
        decision: 'BLOAT_ANTIPATTERN',
        badge: 'ANTI-PATRÓN BLOAT',
        command: '# Sin script deduplicado: el LLM editó .agents/rules/DESIGN.md directamente',
        filesAffected: ['.agents/rules/DESIGN.md', 'AGENTS.md'],
        diffPreview: sig
          ? `## Nota extensa añadida a DESIGN.md (always_on)\n- [Verbose] Contexto completo de ${sig.text} + ejemplos largos (~520 tokens extra en CADA turno futuro).`
          : `## Nota añadida a DESIGN.md (always_on)\n- [Ruido] En Form.tsx el botón decía Enviar y se cambió a Guardar cambios.`,
        writeTokens: writeIn + writeOut,
        futureSavingsPerSession: -1950, // Empeora las sesiones futuras
        step: makeStep('learning', {
          actor: 'agent (always_on)',
          modelTier: 'hydrogen-medium',
          inputTokens: writeIn,
          outputTokens: writeOut,
          status: 'WARN',
          summary: `⚠ ${bloatMsg} Penaliza todos los turnos futuros (+650–850 tok/llamada).`,
          formula: `${writeIn} in + ${writeOut} out editando docs always_on sin filtro ni dedup`
        })
      };
    }

    // strategy.learning === 'smart'
    if (!sig) {
      return {
        decision: 'OMITIR_RUIDO',
        badge: 'FILTRADO (0 NOISE)',
        command: null,
        filesAffected: [],
        diffPreview: '# Regla agent-init: solo registrar evidencia repetible, error de app o cambio de diseño.\n# Cambio puntual de texto -> NO se contamina LEARNINGS.md ni DESIGN.md.',
        writeTokens: 0,
        futureSavingsPerSession: 0,
        step: makeStep('learning', {
          actor: 'agent-init',
          modelTier: 'script',
          inputTokens: 0,
          outputTokens: 0,
          summary: 'Cambio puntual sin patrón repetible: omite registro para mantener .agents/ limpio.',
          formula: '0 tokens — filtro de ruido evita inflar LEARNINGS.md'
        })
      };
    }

    if (warm) {
      return {
        decision: 'DEDUP_REUTILIZADO',
        badge: 'REUTILIZADO + DEDUP',
        command: `python3 .agents/skills/agent-init/scripts/update_agents_md.py --project . --category ${sig.category} --text "${sig.text}"`,
        filesAffected: ['.agents/rules/LEARNINGS.md'],
        diffPreview: `= Hallazgo ya presente en .agents/rules/LEARNINGS.md (deduplicado por add_learning()).\n= Ahorro aplicado en esta sesión: se evitó retry / diagnóstico repetido.`,
        writeTokens: 90,
        futureSavingsPerSession: sig.preventsRetry ? 2600 : 950,
        step: makeStep('learning', {
          actor: 'update_agents_md.py',
          modelTier: 'script',
          inputTokens: 90,
          outputTokens: 0,
          summary: 'Hallazgo reutilizado en esta sesión y deduplicado en LEARNINGS.md (sin duplicados).',
          formula: '90 tok verificación script (0 LLM tokens para escribir)'
        })
      };
    }

    // Sesión en frío con señal real: registrar con update_agents_md.py
    const ruleFlags = sig.ruleKey
      ? ` --rule-key ${sig.ruleKey} --rule-value '${sig.ruleValue}'`
      : '';
    const cmd = `python3 .agents/skills/agent-init/scripts/update_agents_md.py --project . --category ${sig.category} --text "${sig.text}"${ruleFlags}`;
    const filesAffected = ['.agents/rules/LEARNINGS.md', 'AGENTS.md'];
    if (sig.ruleKey) filesAffected.push('.agents/rules/coding-rules.json');
    if (sig.updatesDesignMd) filesAffected.push('.agents/rules/DESIGN.md');

    const diffLines = [
      `--- a/.agents/rules/LEARNINGS.md`,
      `+++ b/.agents/rules/LEARNINGS.md`,
      `@@ ## ${sig.category === 'error' ? 'Errores conocidos de la app' : sig.category === 'design' ? 'Cambios de diseño' : 'Patrones repetitivos'} @@`,
      `+ - ${sig.text}`
    ];
    if (sig.ruleKey) {
      diffLines.push(``, `--- a/.agents/rules/coding-rules.json`, `+ "${sig.ruleKey}": ${sig.ruleValue}`);
    }
    if (sig.updatesDesignMd) {
      diffLines.push(``, `--- a/.agents/rules/DESIGN.md`, `+ - 2026-12-01: ${sig.text}`);
    }

    const inTok = 140;
    const outTok = 70;
    const futureSavings = (sig.preventsRetry ? 2200 : 400) + (sig.savesDiagnosticTurns || 0) * 650;

    return {
      decision: 'ANOTAR',
      badge: `REGISTRADO (${sig.category.toUpperCase()})`,
      command: cmd,
      filesAffected,
      diffPreview: diffLines.join('\n'),
      writeTokens: inTok + outTok,
      futureSavingsPerSession: futureSavings,
      step: makeStep('learning', {
        actor: 'update_agents_md.py',
        modelTier: 'hydrogen-low',
        inputTokens: inTok,
        outputTokens: outTok,
        summary: `Registra hallazgo (${sig.category}) en LEARNINGS.md${sig.ruleKey ? ' + coding-rules.json' : ''}. Ahorra ~${futureSavings} tok/sesión futura.`,
        formula: `${inTok} in + ${outTok} out (invocación CLI determinista)`
      })
    };
  }

  function simulateRun(request, envParams, strategy) {
    const isOrch = strategy.orchestration !== 'single-agent';
    const isOrqGit = strategy.orchestration === 'orchestrator-orq-git';
    const existingCount = Math.max(0, Number(envParams.existingLearningsCount) || 3);
    const warm = !!envParams.warmMemory;

    const steps = [];

    // 1. PRELOAD
    const basePrompt = isOrch ? 1350 : 950;
    let memTokens = 0;
    let memDesc = 'Sin lectura de memoria';
    if (strategy.learning === 'smart') {
      memTokens = 140 + (warm ? existingCount * 40 : 80);
      memDesc = `AGENTS.md índice (140) + LEARNINGS.md (${warm ? existingCount : 2} entradas)`;
    } else if (strategy.learning === 'naive-verbose') {
      memTokens = isOrch ? 1700 : 850;
      memDesc = `⚠ Bloat always_on en DESIGN.md/AGENTS.md (+${memTokens} tok base)`;
    }
    steps.push(makeStep('preload', {
      actor: isOrch ? 'orchestrator + planner' : 'default',
      modelTier: isOrch ? 'inherit' : 'hydrogen-medium',
      inputTokens: basePrompt + memTokens,
      outputTokens: 0,
      status: strategy.learning === 'naive-verbose' ? 'WARN' : 'OK',
      summary: `System prompt + DESIGN.md (${basePrompt}) · ${memDesc}.`,
      formula: `${basePrompt} base + ${memTokens} memoria`
    }));

    // 2. DISCOVERY
    const disc = evaluateDiscovery(request, envParams, strategy);
    steps.push(disc.step);

    if (disc.hardStop) {
      // Abortado en planner: fases siguientes en 0
      steps.push(makeStep('planning', { actor: 'planner', modelTier: 'inherit', status: 'BLOCKED', summary: 'Abortado por Hard Stop en Discovery.' }));
      steps.push(makeStep('execution', { actor: 'workers', modelTier: 'hydrogen-medium', status: 'BLOCKED', summary: 'No ejecutado (plan bloqueado).' }));
      steps.push(makeStep('verify_git', { actor: 'verifier/git', modelTier: 'script', status: 'BLOCKED', summary: 'No ejecutado.' }));
      steps.push(makeStep('learning', { actor: 'agent-init', modelTier: 'script', status: 'BLOCKED', summary: 'No ejecutado.' }));

      return finalizeSummary(request, envParams, strategy, steps, {
        hardStop: true,
        retryAvoided: false,
        retryTriggered: false,
        learningEvaluation: {
          decision: 'NO_APLICA',
          badge: 'BLOQUEADO',
          command: null,
          filesAffected: [],
          diffPreview: '_Ejecución detenida en Planner Hard Stop (>150 archivos / >40 KB sin rag-json)._',
          writeTokens: 0,
          futureSavingsPerSession: 0
        }
      });
    }

    // 3. PLANNING
    if (isOrch) {
      const planIn = 900 + request.filesToTouch * 140 + (strategy.learning === 'naive-verbose' ? 650 : 0);
      const planOut = 320 + request.tasksCount * 115 + (isOrqGit ? 90 : 0);
      steps.push(makeStep('planning', {
        actor: 'planner + orchestrator',
        modelTier: 'inherit',
        inputTokens: planIn,
        outputTokens: planOut,
        summary: `Plan DAG de ${request.tasksCount} tareas (${request.waves} wave${request.waves > 1 ? 's' : ''}) + workers-status.md.`,
        formula: `${planIn} in (contexto + handoff) + ${planOut} out (${request.tasksCount} tareas)`
      }));
    } else {
      const planIn = 350 + request.filesToTouch * 70;
      const planOut = 140 + request.tasksCount * 45;
      steps.push(makeStep('planning', {
        actor: 'default',
        modelTier: 'hydrogen-medium',
        inputTokens: planIn,
        outputTokens: planOut,
        summary: 'Planificación implícita inline en el mismo hilo.',
        formula: `${planIn} in + ${planOut} out`
      }));
    }

    // 4. EXECUTION
    const fileReadTokens = request.filesToTouch * Math.round(request.avgFileLines * 3.1);
    const codeWriteTokens = request.filesToTouch * 260 + request.tasksCount * 140;
    const rawStdout = request.baseStdoutTokens;
    const stdoutTokens = strategy.useSnip ? Math.round(rawStdout * 0.4) : rawStdout;
    const workerPromptOverhead = isOrch ? request.tasksCount * 380 : 180;
    const verbosePenalty = strategy.learning === 'naive-verbose' ? request.tasksCount * 750 : 0;

    // Retry / diagnóstico por memoria fría o sin aprendizaje
    const hasSignal = !!request.learningSignal;
    const memoryHelpsHere = warm && strategy.learning === 'smart' && hasSignal;
    const retryTriggered = !!request.retryRiskWithoutLearning && !memoryHelpsHere;
    const diagnosticTurnsSaved = memoryHelpsHere && request.learningSignal.savesDiagnosticTurns
      ? request.learningSignal.savesDiagnosticTurns * 650
      : 0;

    let extraRetryIn = 0;
    let extraRetryOut = 0;
    if (retryTriggered) {
      extraRetryIn = isOrch ? 1850 : 1450;
      extraRetryOut = isOrch ? 520 : 420;
    } else if (hasSignal && !memoryHelpsHere && request.learningSignal.savesDiagnosticTurns) {
      extraRetryIn = request.learningSignal.savesDiagnosticTurns * 520;
      extraRetryOut = request.learningSignal.savesDiagnosticTurns * 140;
    }

    const execTier = isOrch
      ? (retryTriggered ? 'argon-low' : (request.complexity === 'low' ? 'hydrogen-low' : request.complexity === 'high' ? 'argon-low' : 'hydrogen-medium'))
      : 'hydrogen-medium';
    const execIn = fileReadTokens + stdoutTokens + workerPromptOverhead + verbosePenalty + extraRetryIn;
    const execOut = codeWriteTokens + extraRetryOut;
    const parallelFactor = isOrch ? Math.max(1, Math.min(5, Math.ceil(request.tasksCount / Math.max(1, request.waves)))) : 1;

    const execNotes = [];
    if (strategy.useSnip) execNotes.push(`snip -60% stdout (${rawStdout}→${stdoutTokens})`);
    if (memoryHelpsHere) execNotes.push('♻ retry/diagnóstico evitado por LEARNINGS.md');
    if (retryTriggered) execNotes.push('⚠ 1 retry escalado por falta de contexto previo');
    if (verbosePenalty > 0) execNotes.push(`+${verbosePenalty} tok bloat always_on`);

    steps.push(makeStep('execution', {
      actor: isOrch ? `build-orquestor-cli (${request.tasksCount} workers)` : 'default',
      modelTier: execTier,
      inputTokens: execIn,
      outputTokens: execOut,
      parallelFactor,
      status: retryTriggered || verbosePenalty > 0 ? 'WARN' : 'OK',
      summary: execNotes.length ? execNotes.join(' · ') : `Implementación limpia en ${request.waves} wave(s).`,
      formula: `${fileReadTokens} archivos + ${stdoutTokens} stdout + ${workerPromptOverhead} contrato${extraRetryIn ? ` + ${extraRetryIn + extraRetryOut} retry` : ''}${verbosePenalty ? ` + ${verbosePenalty} bloat` : ''}`
    }));

    // 5. VERIFY & GIT
    let verIn = 0;
    let verOut = 0;
    let verLatency = 0;
    if (strategy.useVerifier && request.hasUiImpact) {
      const snapRaw = 2100 + request.filesToTouch * 180;
      verIn = strategy.useSnip ? Math.round(snapRaw * 0.68) : snapRaw;
      verOut = 320;
      verLatency = 14.5;
    }

    let gitIn = 0;
    let gitOut = 0;
    let gitTier = 'script';
    let gitLabel = '';
    if (isOrqGit) {
      gitIn = 110 + request.tasksCount * 35; // Solo lectura del JSON de 1 línea de orq-git.ps1
      gitOut = 45;
      gitTier = 'flash_lite';
      gitLabel = `orq-git.ps1 (0 tokens LLM de Git, ${gitIn + gitOut} tok lectura JSON)`;
    } else if (strategy.orchestration === 'orchestrator-vc') {
      gitIn = 950 + request.tasksCount * 210;
      gitOut = 210 + request.tasksCount * 55;
      gitTier = 'flash_lite';
      gitLabel = `control-versiones LLM (${gitIn + gitOut} tok)`;
    } else {
      gitIn = 190;
      gitOut = 60;
      gitTier = 'hydrogen-medium';
      gitLabel = `git CLI directo (${gitIn + gitOut} tok)`;
    }

    const vgIn = verIn + gitIn;
    const vgOut = verOut + gitOut;
    const vgTier = verIn > 0 ? 'hydrogen-medium' : gitTier;
    const vgCost = Number((calcCost(verIn > 0 ? 'hydrogen-medium' : 'script', verIn, verOut) + calcCost(gitTier, gitIn, gitOut)).toFixed(4));
    const vgLat = Number((verLatency + (isOrqGit ? 1.8 : 4.2)).toFixed(1));

    const vgStep = makeStep('verify_git', {
      actor: verIn > 0 ? `verifier + ${isOrqGit ? 'orq-git.ps1' : 'vc'}` : (isOrqGit ? 'orq-git.ps1' : 'git'),
      modelTier: vgTier,
      inputTokens: vgIn,
      outputTokens: vgOut,
      latencySec: vgLat,
      summary: `${verIn > 0 ? 'playwright-cli activo' : 'UI Verification: none'} · ${gitLabel}`,
      formula: `Verifier: ${verIn + verOut} tok | Git: ${gitIn + gitOut} tok`
    });
    vgStep.costUnits = vgCost;
    steps.push(vgStep);

    // 6. LEARNING
    const learnEval = evaluateLearningStep(request, envParams, strategy);
    steps.push(learnEval.step);

    return finalizeSummary(request, envParams, strategy, steps, {
      hardStop: false,
      retryAvoided: memoryHelpsHere,
      retryTriggered,
      diagnosticTurnsSaved,
      learningEvaluation: learnEval
    });
  }

  function finalizeSummary(request, envParams, strategy, steps, flags) {
    const totalLlmTokens = steps.reduce((acc, s) => acc + s.inputTokens + s.outputTokens, 0);
    const totalEmbedTokens = steps.reduce((acc, s) => acc + s.embedTokens, 0);
    const totalTokens = totalLlmTokens + totalEmbedTokens;
    const totalCostUnits = Number(steps.reduce((acc, s) => acc + s.costUnits, 0).toFixed(4));
    const totalLatencySec = Number(steps.reduce((acc, s) => acc + s.latencySec, 0).toFixed(1));

    // Calcular Efficiency Score (0-100) relativo a escala de la petición
    let score = 100;
    if (flags.hardStop) {
      score = 8;
    } else {
      const baselineByComplexity = request.complexity === 'low' ? 2800 : request.complexity === 'high' ? 16500 : 8800;
      const tokenRatio = totalTokens / baselineByComplexity;
      score -= Math.max(0, (tokenRatio - 0.55) * 32);
      score -= totalCostUnits * 1.45;
      score -= totalLatencySec * 0.22;
      if (flags.retryTriggered) score -= 9;
      if (strategy.learning === 'naive-verbose') score -= 14;
      if (flags.learningEvaluation && (flags.learningEvaluation.decision === 'ANOTAR' || flags.learningEvaluation.decision === 'DEDUP_REUTILIZADO' || flags.learningEvaluation.decision === 'OMITIR_RUIDO')) {
        score += 6;
      }
      if (strategy.orchestration === 'orchestrator-orq-git') score += 4;
      if (request.knownExactFile && strategy.orchestration !== 'single-agent') score -= 6; // Overhead de orquestación en cambio trivial
      score = Math.max(12, Math.min(99, Math.round(score)));
    }

    return {
      requestId: request.id,
      strategy: { ...strategy },
      steps,
      totalLlmTokens,
      totalEmbedTokens,
      totalTokens,
      totalCostUnits,
      totalLatencySec,
      hardStop: flags.hardStop,
      retryAvoided: !!flags.retryAvoided,
      retryTriggered: !!flags.retryTriggered,
      efficiencyScore: score,
      learningEvaluation: flags.learningEvaluation
    };
  }

  function buildMultiSessionProjection(request, envParams, baseStrategy) {
    const policies = ['off', 'smart', 'naive-verbose'];
    const series = {};

    policies.forEach(policy => {
      let cumulative = 0;
      const points = [];
      for (let s = 1; s <= 5; s++) {
        const simEnv = {
          ...envParams,
          warmMemory: s > 1 ? (policy !== 'off') : envParams.warmMemory,
          existingLearningsCount: (Number(envParams.existingLearningsCount) || 3) + (s > 1 && policy === 'smart' ? 1 : 0),
          ragIndexed: s > 1 ? true : envParams.ragIndexed
        };
        const res = simulateRun(request, simEnv, { ...baseStrategy, learning: policy });
        // En naive-verbose, el bloat crece acumulativamente cada sesión
        const extraAccumulatedBloat = policy === 'naive-verbose' ? (s - 1) * 950 : 0;
        const sessionTokens = res.totalTokens + extraAccumulatedBloat;
        cumulative += sessionTokens;
        points.push({ session: s, sessionTokens, cumulativeTokens: cumulative });
      }
      series[policy] = points;
    });

    let paybackSession = null;
    for (let i = 0; i < 5; i++) {
      if (series.smart[i].cumulativeTokens <= series.off[i].cumulativeTokens) {
        paybackSession = i + 1;
        break;
      }
    }

    const totalOff = series.off[4].cumulativeTokens;
    const totalSmart = series.smart[4].cumulativeTokens;
    const totalVerbose = series['naive-verbose'][4].cumulativeTokens;

    return {
      series,
      paybackSession,
      netSavingsVsOff: totalOff - totalSmart,
      netSavingsVsVerbose: totalVerbose - totalSmart
    };
  }

  function buildBreakEvenCurve(request, envParams, baseStrategy) {
    const filePoints = [15, 40, 80, 120, 150, 200, 280, 380];
    const ratioKbPerFile = (Number(envParams.mapSizeKb) || 30) / Math.max(1, Number(envParams.repoFiles) || 100);
    const discoveries = ['direct', 'mapper-full', 'mapper-light', 'project-mapper-inject', 'rag-json'];

    const series = {};
    discoveries.forEach(discKey => {
      series[discKey] = filePoints.map(files => {
        const mapSizeKb = Math.max(5, Math.round(files * Math.max(0.26, ratioKbPerFile)));
        const res = simulateRun(
          request,
          { ...envParams, repoFiles: files, mapSizeKb },
          { ...baseStrategy, discovery: discKey }
        );
        const discStep = res.steps.find(s => s.phaseId === 'discovery');
        const tokens = discStep.meta && discStep.meta.avoidedMapTokens
          ? discStep.meta.avoidedMapTokens
          : discStep.totalTokens;
        return {
          files,
          mapSizeKb,
          tokens,
          hardStop: res.hardStop
        };
      });
    });

    return { filePoints, series };
  }

  function runAutoBenchmark(request, envParams) {
    const candidates = [
      { label: 'Lectura directa + Agente único', discovery: 'direct', orchestration: 'single-agent', learning: 'smart', useVerifier: false, useSnip: true },
      { label: 'project-mapper-simple (full) + Orq. VC', discovery: 'mapper-full', orchestration: 'orchestrator-vc', learning: 'smart', useVerifier: request.hasUiImpact, useSnip: false },
      { label: 'project-mapper-simple --light + Orq. VC', discovery: 'mapper-light', orchestration: 'orchestrator-vc', learning: 'smart', useVerifier: request.hasUiImpact, useSnip: true },
      { label: 'project-mapper (inject) + orq-git.ps1', discovery: 'project-mapper-inject', orchestration: 'orchestrator-orq-git', learning: 'smart', useVerifier: request.hasUiImpact, useSnip: true },
      { label: 'rag-json + Orq. control-versiones', discovery: 'rag-json', orchestration: 'orchestrator-vc', learning: 'smart', useVerifier: request.hasUiImpact, useSnip: false },
      { label: 'rag-json + orq-git.ps1 + snip + Smart', discovery: 'rag-json', orchestration: 'orchestrator-orq-git', learning: 'smart', useVerifier: request.hasUiImpact, useSnip: true },
      { label: 'rag-json + orq-git.ps1 + Sin memoria', discovery: 'rag-json', orchestration: 'orchestrator-orq-git', learning: 'off', useVerifier: request.hasUiImpact, useSnip: true },
      { label: 'rag-json + orq-git.ps1 + Anti-patrón Verbose', discovery: 'rag-json', orchestration: 'orchestrator-orq-git', learning: 'naive-verbose', useVerifier: request.hasUiImpact, useSnip: false }
    ];

    const results = candidates.map(c => {
      const strategy = {
        discovery: c.discovery,
        orchestration: c.orchestration,
        learning: c.learning,
        useVerifier: c.useVerifier,
        useSnip: c.useSnip
      };
      const sim = simulateRun(request, envParams, strategy);
      const proj = buildMultiSessionProjection(request, envParams, strategy);
      return {
        label: c.label,
        strategy,
        totalTokens: sim.totalTokens,
        totalCostUnits: sim.totalCostUnits,
        totalLatencySec: sim.totalLatencySec,
        efficiencyScore: sim.efficiencyScore,
        hardStop: sim.hardStop,
        fiveSessionTokens: proj.series[c.learning][4].cumulativeTokens
      };
    });

    results.sort((a, b) => {
      if (a.hardStop !== b.hardStop) return a.hardStop ? 1 : -1;
      return b.efficiencyScore - a.efficiencyScore;
    });

    return results.map((r, idx) => ({
      ...r,
      rank: idx + 1,
      verdictTag: r.hardStop
        ? '🚫 Hard Stop'
        : idx === 0
          ? '🏆 Óptimo'
          : r.efficiencyScore >= 75
            ? '✅ Eficiente'
            : '⚠ Overhead alto'
    }));
  }

  function compareResults(resA, resB, request) {
    if (resA.hardStop && !resB.hardStop) {
      return {
        winner: 'B',
        deltaTokens: resA.totalTokens - resB.totalTokens,
        deltaPct: 100,
        headline: 'Estrategia B gana — Estrategia A fue bloqueada por Hard Stop (>150 archivos / >40 KB)',
        detail: 'planner.md exige rag-json cuando el mapa supera 150 archivos o 40 KB para evitar saturar la ventana de contexto.'
      };
    }
    if (resB.hardStop && !resA.hardStop) {
      return {
        winner: 'A',
        deltaTokens: resB.totalTokens - resA.totalTokens,
        deltaPct: 100,
        headline: 'Estrategia A gana — Estrategia B fue bloqueada por Hard Stop',
        detail: 'Cambiá B a rag-json o project-mapper (inject) para repositorios grandes.'
      };
    }
    if (resA.hardStop && resB.hardStop) {
      return {
        winner: 'TIE',
        deltaTokens: 0,
        deltaPct: 0,
        headline: 'Ambas estrategias dispararon Hard Stop',
        detail: 'Ninguna puede planificar sin rag-json o project-mapper (inject) con este tamaño de repositorio.'
      };
    }

    const winner = resB.efficiencyScore >= resA.efficiencyScore ? 'B' : 'A';
    const best = winner === 'B' ? resB : resA;
    const other = winner === 'B' ? resA : resB;
    const diffTok = other.totalTokens - best.totalTokens;
    const pct = other.totalTokens > 0 ? Math.round((Math.abs(diffTok) / other.totalTokens) * 100) : 0;

    let detail = `Ahorra ${Math.abs(diffTok).toLocaleString()} tokens (${pct}%) y reduce latencia a ${best.totalLatencySec}s.`;
    if (request.knownExactFile && best.strategy.orchestration === 'single-agent') {
      detail = `En tareas simples de archivo conocido, evitar rag-json y subagentes ahorra ${Math.abs(diffTok).toLocaleString()} tokens (${pct}%).`;
    } else if (diffTok < 0) {
      detail = `Gasta ${Math.abs(diffTok).toLocaleString()} tokens más ahora, pero obtiene mayor índice de eficiencia (${best.efficiencyScore} vs ${other.efficiencyScore}) por calidad, paralelismo o aprendizaje.`;
    }

    return {
      winner,
      deltaTokens: resA.totalTokens - resB.totalTokens,
      deltaPct: pct,
      headline: `Estrategia ${winner} es más eficiente (Score ${best.efficiencyScore} vs ${other.efficiencyScore})`,
      detail
    };
  }

  class CompareStepper {
    constructor(request, envParams, strategyA, strategyB) {
      this.request = request;
      this.envParams = envParams;
      this.strategyA = strategyA;
      this.strategyB = strategyB;
      this.reset();
    }

    reset() {
      this.fullA = simulateRun(this.request, this.envParams, this.strategyA);
      this.fullB = simulateRun(this.request, this.envParams, this.strategyB);
      this.currentIndex = 0; // 0..6
      this.status = 'IDLE'; // IDLE | RUNNING | DONE | BLOCKED
      this.trace = [];
    }

    step() {
      if (this.currentIndex >= PHASE_DEFS.length) {
        return false;
      }
      if (this.status === 'IDLE') this.status = 'RUNNING';
      const idx = this.currentIndex;
      const stepA = this.fullA.steps[idx];
      const stepB = this.fullB.steps[idx];

      this.trace.push({
        phaseIndex: idx + 1,
        phaseLabel: PHASE_DEFS[idx].label,
        a: stepA,
        b: stepB
      });

      this.currentIndex += 1;
      if (this.currentIndex >= PHASE_DEFS.length) {
        this.status = (this.fullA.hardStop && this.fullB.hardStop) ? 'BLOCKED' : 'DONE';
      }
      return true;
    }

    runAll() {
      while (this.step()) { /* avanzar hasta completar */ }
    }

    getProgressSnapshot() {
      const doneCount = this.currentIndex;
      const sliceA = this.fullA.steps.slice(0, doneCount);
      const sliceB = this.fullB.steps.slice(0, doneCount);
      const sum = (arr, fn) => arr.reduce((a, x) => a + fn(x), 0);
      return {
        doneCount,
        totalPhases: PHASE_DEFS.length,
        tokensA: sum(sliceA, s => s.totalTokens),
        tokensB: sum(sliceB, s => s.totalTokens),
        costA: Number(sum(sliceA, s => s.costUnits).toFixed(4)),
        costB: Number(sum(sliceB, s => s.costUnits).toFixed(4)),
        latA: Number(sum(sliceA, s => s.latencySec).toFixed(1)),
        latB: Number(sum(sliceB, s => s.latencySec).toFixed(1))
      };
    }
  }

  const EffSimEngine = {
    PHASE_DEFS,
    HARD_STOP_FILES,
    HARD_STOP_KB,
    simulateRun,
    buildMultiSessionProjection,
    buildBreakEvenCurve,
    runAutoBenchmark,
    compareResults,
    CompareStepper
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = EffSimEngine;
  } else {
    root.EffSimEngine = EffSimEngine;
  }
})(typeof window !== 'undefined' ? window : globalThis);
