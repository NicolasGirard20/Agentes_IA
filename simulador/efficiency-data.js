// Datos, catálogo de peticiones, alternativas del entorno y presets de comparación A vs B
(function (root) {
  'use strict';

  const MODEL_TIERS = {
    'flash_lite': {
      label: 'flash_lite',
      costPer1kIn: 0.08,
      costPer1kOut: 0.24,
      speedFactor: 0.6
    },
    'hydrogen-low': {
      label: 'gemini-4-hydrogen-low',
      costPer1kIn: 0.15,
      costPer1kOut: 0.45,
      speedFactor: 0.75
    },
    'hydrogen-medium': {
      label: 'gemini-4-hydrogen-medium',
      costPer1kIn: 0.35,
      costPer1kOut: 1.05,
      speedFactor: 1.0
    },
    'argon-low': {
      label: 'gemini-4-argon-low',
      costPer1kIn: 0.90,
      costPer1kOut: 2.70,
      speedFactor: 1.35
    },
    'inherit': {
      label: 'inherit (Argon Medium)',
      costPer1kIn: 1.40,
      costPer1kOut: 4.20,
      speedFactor: 1.55
    },
    'embed': {
      label: 'text-embedding-3-small (OpenRouter)',
      costPer1kIn: 0.02,
      costPer1kOut: 0.0,
      speedFactor: 0.2
    },
    'script': {
      label: 'script determinista (0 LLM)',
      costPer1kIn: 0.0,
      costPer1kOut: 0.0,
      speedFactor: 0.15
    }
  };

  const ALTERNATIVES = {
    discovery: {
      'direct': {
        id: 'direct',
        name: 'Lectura directa / grep',
        badge: 'SIN MAPA',
        short: 'read_file directo o búsqueda grep/Get-ChildItem exploratoria.'
      },
      'mapper-full': {
        id: 'mapper-full',
        name: 'project-mapper-simple (full)',
        badge: 'JSON COMPLETO',
        short: 'Inyecta project_map.json completo en el contexto. Hard Stop >150 archivos o >40 KB.'
      },
      'mapper-light': {
        id: 'mapper-light',
        name: 'project-mapper-simple --light',
        badge: '--LIGHT (-65%)',
        short: 'Mapa resumido (~35% del tamaño). Mantiene umbral de 150 archivos / 40 KB en planner.'
      },
      'project-mapper-inject': {
        id: 'project-mapper-inject',
        name: 'project-mapper (compress + inject)',
        badge: 'CONTEXT TASK',
        short: 'Filtra con compress_context.py + inject_relevant.py → context_task.json.'
      },
      'rag-json': {
        id: 'rag-json',
        name: 'rag-json (Qdrant + OpenRouter)',
        badge: 'RAG HÍBRIDO',
        short: 'Consulta semántica top-3 en 1 línea por archivo sin cargar project_map.json al LLM.'
      }
    },
    orchestration: {
      'single-agent': {
        id: 'single-agent',
        name: 'Agente único (default)',
        badge: '1 HILO',
        short: 'Un solo agente planifica, edita, verifica y hace git sin subagentes.'
      },
      'orchestrator-vc': {
        id: 'orchestrator-vc',
        name: 'Orquestador + control-versiones (LLM)',
        badge: 'AGENTS/',
        short: 'orchestrator → planner → build-orquestor-cli → control-versiones (flash_lite).'
      },
      'orchestrator-orq-git': {
        id: 'orchestrator-orq-git',
        name: 'Orquestador + orq-git.ps1 (worktree)',
        badge: '0 TOKENS GIT',
        short: 'agents-orchest-git-win: worktrees aislados y script orq-git.ps1 determinista.'
      }
    },
    learning: {
      'off': {
        id: 'off',
        name: 'Sin aprendizaje',
        badge: 'SIN MEMORIA',
        short: 'No lee AGENTS.md / LEARNINGS.md ni registra hallazgos.'
      },
      'smart': {
        id: 'smart',
        name: 'Aprendizaje eficiente (update_agents_md)',
        badge: 'SMART ROI',
        short: 'Índice liviano AGENTS.md + registro deduplicado en LEARNINGS.md / coding-rules.json.'
      },
      'naive-verbose': {
        id: 'naive-verbose',
        name: 'Anti-patrón verbose (always_on)',
        badge: 'BLOAT',
        short: 'Anota ruido sin filtro directo en DESIGN.md / AGENTS.md inflando cada turno futuro.'
      }
    }
  };

  const REQUESTS = [
    {
      id: 'p1-simple',
      title: '1. Simple — Cambio puntual en archivo conocido',
      badge: 'SIMPLE',
      prompt: 'Cambiar el texto del botón "Enviar" a "Guardar cambios" en src/components/Form.tsx',
      complexity: 'low',
      knownExactFile: true,
      conceptualQuery: false,
      filesToTouch: 1,
      tasksCount: 1,
      waves: 1,
      hasUiImpact: false,
      defaultRepoFiles: 45,
      defaultMapKb: 14,
      avgFileLines: 140,
      baseStdoutTokens: 450,
      retryRiskWithoutLearning: false,
      learningSignal: null
    },
    {
      id: 'p2-bug-recurrent',
      title: '2. Media — Bug recurrente en endpoint backend',
      badge: 'MEDIA',
      prompt: 'Corregir error 500 en POST /api/orders cuando falta el header X-Tenant-Id',
      complexity: 'medium',
      knownExactFile: false,
      conceptualQuery: false,
      filesToTouch: 2,
      tasksCount: 2,
      waves: 1,
      hasUiImpact: false,
      defaultRepoFiles: 85,
      defaultMapKb: 26,
      avgFileLines: 210,
      baseStdoutTokens: 1600,
      retryRiskWithoutLearning: true,
      learningSignal: {
        category: 'error',
        text: 'El endpoint /api/orders falla con 500 si falta el header X-Tenant-Id; validar en middleware tenantGuard',
        ruleKey: null,
        ruleValue: null,
        preventsRetry: true,
        savesDiagnosticTurns: 2,
        updatesDesignMd: false
      }
    },
    {
      id: 'p3-conceptual-medium',
      title: '3. Media-Alta — Feature conceptual en repo mediano',
      badge: 'CONCEPTUAL',
      prompt: 'Agregar validación de permisos por rol en el flujo de facturación y mostrar alerta en la UI',
      complexity: 'medium',
      knownExactFile: false,
      conceptualQuery: true,
      filesToTouch: 4,
      tasksCount: 3,
      waves: 2,
      hasUiImpact: true,
      defaultRepoFiles: 120,
      defaultMapKb: 34,
      avgFileLines: 260,
      baseStdoutTokens: 2800,
      retryRiskWithoutLearning: false,
      learningSignal: {
        category: 'repetitive',
        text: 'Las vistas de facturación requieren verificar roleGuard antes de renderizar acciones destructivas',
        ruleKey: null,
        ruleValue: null,
        preventsRetry: false,
        savesDiagnosticTurns: 1,
        updatesDesignMd: false
      }
    },
    {
      id: 'p4-complex-large',
      title: '4. Compleja — Refactor OAuth2 en repo grande (>150 archivos)',
      badge: 'COMPLEJA',
      prompt: 'Implementar autenticación OAuth2 con refresh tokens, middleware de sesión, pantalla de login y tests E2E',
      complexity: 'high',
      knownExactFile: false,
      conceptualQuery: true,
      filesToTouch: 6,
      tasksCount: 5,
      waves: 2,
      hasUiImpact: true,
      defaultRepoFiles: 320,
      defaultMapKb: 95,
      avgFileLines: 310,
      baseStdoutTokens: 5200,
      retryRiskWithoutLearning: true,
      learningSignal: {
        category: 'error',
        text: 'Refresh token en OAuth2 requiere rotación atómica y cookie HttpOnly SameSite=Lax para pasar E2E',
        ruleKey: 'auth.session_cookie',
        ruleValue: '"HttpOnly; SameSite=Lax"',
        preventsRetry: true,
        savesDiagnosticTurns: 2,
        updatesDesignMd: false
      }
    },
    {
      id: 'p5-pattern-design',
      title: '5. Patrón + Diseño — Migración de modales y lint obligatorio',
      badge: 'PATRÓN',
      prompt: 'Migrar modales de usuarios y reportes al nuevo estilo rounded-lg y asegurar npm run lint al terminar',
      complexity: 'medium',
      knownExactFile: false,
      conceptualQuery: true,
      filesToTouch: 4,
      tasksCount: 3,
      waves: 2,
      hasUiImpact: true,
      defaultRepoFiles: 110,
      defaultMapKb: 32,
      avgFileLines: 220,
      baseStdoutTokens: 2400,
      retryRiskWithoutLearning: true,
      learningSignal: {
        category: 'design',
        text: 'Modales y botones primarios usan rounded-lg; ejecutar siempre npm run lint al finalizar',
        ruleKey: 'styling.modal_radius',
        ruleValue: '"rounded-lg"',
        preventsRetry: true,
        savesDiagnosticTurns: 2,
        updatesDesignMd: true
      }
    }
  ];

  const COMPARISON_PRESETS = [
    {
      id: 'rag-vs-mapper',
      name: 'rag-json vs project-mapper-simple',
      badge: 'DISCOVERY',
      description: 'Compara inyectar el mapa JSON completo vs consulta semántica top-3 con rag-json.',
      strategyA: {
        discovery: 'mapper-full',
        orchestration: 'orchestrator-vc',
        learning: 'smart',
        useVerifier: true,
        useSnip: false
      },
      strategyB: {
        discovery: 'rag-json',
        orchestration: 'orchestrator-vc',
        learning: 'smart',
        useVerifier: true,
        useSnip: false
      }
    },
    {
      id: 'orq-git-vs-vc',
      name: 'orq-git.ps1 vs control-versiones (LLM)',
      badge: 'GIT + SNIP',
      description: 'Mide el ahorro de reemplazar el subagente LLM de Git por orq-git.ps1 + opencode-snip.',
      strategyA: {
        discovery: 'rag-json',
        orchestration: 'orchestrator-vc',
        learning: 'smart',
        useVerifier: true,
        useSnip: false
      },
      strategyB: {
        discovery: 'rag-json',
        orchestration: 'orchestrator-orq-git',
        learning: 'smart',
        useVerifier: true,
        useSnip: true
      }
    },
    {
      id: 'single-vs-orch',
      name: 'Agente único vs Orquestador multi-worker',
      badge: 'ARQUITECTURA',
      description: 'Contrasta cuándo un agente único gana en tareas triviales vs orquestación en paralelo.',
      strategyA: {
        discovery: 'direct',
        orchestration: 'single-agent',
        learning: 'off',
        useVerifier: false,
        useSnip: false
      },
      strategyB: {
        discovery: 'rag-json',
        orchestration: 'orchestrator-orq-git',
        learning: 'smart',
        useVerifier: true,
        useSnip: true
      }
    },
    {
      id: 'learning-roi',
      name: 'Aprendizaje eficiente vs Sin memoria',
      badge: 'LEARNINGS',
      description: 'Compara sesiones sin memoria frente a update_agents_md.py + LEARNINGS.md.',
      strategyA: {
        discovery: 'rag-json',
        orchestration: 'orchestrator-orq-git',
        learning: 'off',
        useVerifier: true,
        useSnip: true
      },
      strategyB: {
        discovery: 'rag-json',
        orchestration: 'orchestrator-orq-git',
        learning: 'smart',
        useVerifier: true,
        useSnip: true
      }
    },
    {
      id: 'learning-bloat',
      name: 'Anti-patrón Verbose vs Aprendizaje Smart',
      badge: 'ANTI-BLOAT',
      description: 'Demuestra el costo de inflar DESIGN.md/AGENTS.md always_on frente a LEARNINGS.md deduplicado.',
      strategyA: {
        discovery: 'rag-json',
        orchestration: 'orchestrator-orq-git',
        learning: 'naive-verbose',
        useVerifier: true,
        useSnip: true
      },
      strategyB: {
        discovery: 'rag-json',
        orchestration: 'orchestrator-orq-git',
        learning: 'smart',
        useVerifier: true,
        useSnip: true
      }
    }
  ];

  const EFF_DATA = {
    MODEL_TIERS,
    ALTERNATIVES,
    REQUESTS,
    COMPARISON_PRESETS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = EFF_DATA;
  } else {
    root.EFF_DATA = EFF_DATA;
  }
})(typeof window !== 'undefined' ? window : globalThis);
