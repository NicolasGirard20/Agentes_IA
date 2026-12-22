# Plan de mejora: Estrategia de búsqueda (`agent-init`), `rag-json` y `project-mapper-simple`

> **Objetivo:** Reducir la cantidad de archivos y tokens que leen los agentes al buscar código, estableciendo **reglas claras desde el inicio del proyecto** (`agent-init` + agentes `planner`/`test`) y cerrando un **ciclo de retroalimentación local** entre `rag-json` y `project-mapper-simple` para mejorar la precisión de forma continua y medible.

> **Estado:** Implementado en el repositorio (`local/.agents/skills/*`, `local/.agents/rules/coding-rules.json`, `general/gemini/.gemini/config/agents{,_linux}/{planner,test}.md`, `simulador/agy-tokens-server.js` y `simulador/agy-tokens.html`) y sincronizado con la configuración global (`~/.gemini/config/`).

---

## 1. Reglas de búsqueda desde `agent-init` y agentes

Incorporar una **única fuente de verdad** (`.agents/rules/coding-rules.json`, bloque `search`) para decidir cuándo usar `rag-json` frente a la búsqueda directa:

| Archivo / Componente | Cambio aplicado |
| :--- | :--- |
| **`.agents/rules/coding-rules.json`** *(plantillas, `scaffold_rules.py`, `generate_framework_rules.py`, `local/.agents/rules/coding-rules.json`)* | Bloque `search` con `prefer_rag_json`, `rag_json_when`, `direct_search_when` y `max_files_before_rag: 2`. |
| **`.agents/rules/DESIGN.md`** *(`generate_design.py`)* | Tabla de decisión (`caso → herramienta`), invocación de `rag.sh` en Windows vía **Git Bash** (`C:\Program Files\Git\bin\bash.exe`), regla de leer solo devueltos y `deps:` relevantes, y comando `--feedback` para *misses*. |
| **`AGENTS.md`** *(`update_agents_md.py`)* | Entradas en la tabla índice apuntando a `.agents/rag-feedback/` y `.agents/rules/rag-overrides.json`. |
| **`agent-init/SKILL.md`** | Documenta el bloque `search`, la tabla de decisión, `.agents/rag-feedback/` en `.gitignore` y su validación. |
| **Agentes `planner.md` y `test.md`** *(`agents/` y `agents_linux/`)* | Alineados al bloque `search` de `coding-rules.json`, `max_files_before_rag`, invocación con Git Bash en Windows y registro de `--feedback` solo ante *misses* claros. |

---

## 2. Ciclo de retroalimentación (*feedback loop*) para `rag-json`

Registrar qué consultas funcionan y cuáles fallan **sin gastar tokens de LLM** en cada búsqueda.

### A. Logging automático y feedback explícito (`rag.sh` + `search_readme_openrouter.py`)

- **Compatibilidad Windows / Git Bash:** `rag.sh` normaliza rutas con `cygpath -m` cuando está disponible y resuelve la raíz del proyecto (`--project-root`), funcionando tanto en instalación local como global.
- **Logging JSONL local (`.agents/rag-feedback/queries.jsonl`):** trunca y sanitiza secretos en la consulta, incluye rotación automática (`MAX_LOG_LINES = 1000`), y guarda: `ts`, `query_id`, `project`, `query`, `returned`, `deps_returned`, `scores`, `top_k`, `min_score`, `rel_cutoff`, `hit_count`. Desactivable con `--no-log` o `RAG_NO_LOG=1`.
- **`query_id` visible:** se expone en `--json` (`"query_id"`) y en una línea compacta `[query_id: <id>]` al final de `--rag`.
- **Fast-path `--feedback` (stdlib puro, sin Qdrant ni `OPENROUTER_API_KEY`):** registra en `.agents/rag-feedback/feedback.jsonl`.

```powershell
# Windows (PowerShell vía Git Bash):
& "C:\Program Files\Git\bin\bash.exe" .agents/skills/rag-json/scripts/rag.sh `
  --feedback <query_id> --used "archivo1" --missed "archivo2" --reason "faltaba sinónimo"
```

### B. Detección automática cruzando `transcript.jsonl` (`analyze_rag_feedback.py`)

Script stdlib que cruza `queries.jsonl` + `feedback.jsonl` + uno o más `transcript.jsonl` (`--transcript`, repetible para subagentes, o `--auto-transcript`), usando **ventana de atribución** hasta el siguiente `rag.sh` o mensaje de usuario:

| Clasificación | Criterio de detección |
| :--- | :--- |
| **Hit útil** | Archivo devuelto en `returned` que luego fue leído/editado o marcado en `--used`. |
| **Dep esperada** | Archivo devuelto en `deps:` que luego fue leído/editado *(no cuenta como miss ni ruido)*. |
| **Ruido** | Archivo devuelto que nunca se abrió ni se usó. |
| **Miss real** | Archivo abierto tras `grep`/`rg`/`Select-String`/`find` no incluido en `returned` ni `deps:`, o marcado en `--missed`. |
| **Bypass** | Más de `max_files_before_rag` lecturas/búsquedas directas seguidas sin llamar a `rag-json`. |

### C. Métricas concretas y acciones sugeridas

- **Hit Rate @ Top-K**, **Recall @ K**, **MRR**, **ruido promedio** y **eventos de bypass**.
- **Top consultas fallidas** y **archivos frecuentes como ruido**.
- **Acciones sugeridas:** sinónimos en `rag-overrides.json`, ajuste de pesos/umbrales, candidatos a `skip_prefixes`, y comando `--refresh-files ... --from-feedback` para `project-mapper-simple`.
- Exportable a Markdown (`--report RAG_REPORT.md`), JSON (`--json`) y borrador de overrides (`--suggest-overrides`).

---

## 3. Retroalimentación hacia `project-mapper-simple` (*mapper*)

- **Fuente única de verdad (no editar `project_map.json` a mano):** `generate_map.py` fusiona `metadata.synonyms` combinando sinónimos previos validados, `.agents/rules/mapper-profile.json` y `.agents/rules/rag-overrides.json`.
- **Re-enriquecimiento dirigido con bypass de caché:** nuevos flags `--refresh-files ruta1,ruta2`, `--failure-context "<texto>"` y `--from-feedback` (lee *misses* de `.agents/rag-feedback/` e inyecta contexto al prompt de `llm_enricher.py`).

---

## 4. Calibración segura (`rag-overrides.json` + `eval_rag.py`)

No modificar pesos ni código automáticamente tras cada consulta:

| Nivel | Alcance y criterio de aplicación |
| :--- | :--- |
| **Nivel rápido** *(local y seguro)* | Actualizar `synonyms` / `skip_prefixes` en `.agents/rules/rag-overrides.json` (compartido por `rag-json` y `project-mapper-simple`) y reindexar incrementalmente. |
| **Nivel calibración** *(periódico)* | Externalizados `weights` (`dense`, `lexical`, `boost`, `dense_floor`) y `thresholds` (`top_k`, `min_score`, `rel_cutoff`) en `.agents/rules/rag-overrides.json` (precedencia: CLI > overrides > defecto). |
| **Evaluación con regresiones (`eval_rag.py`)** | Mide `Hit Rate`, `Recall`, `MRR` y `Avg Noise` sobre `eval_queries.jsonl` (modo vivo sin contaminar logs o modo offline `--predictions`), compara con `--baseline` y falla con `--fail-on-regression` si empeora alguna query previa. |

---

## 5. Orden de implementación

1. ✅ Actualizar `agent-init` (plantillas, generadores, `DESIGN.md` con Git Bash, `AGENTS.md`, `SKILL.md`) y agentes `planner.md`/`test.md`.
2. ✅ Agregar logging JSONL, rotación/redacción, `rag-overrides.json` y fast-path `--feedback` en `rag-json` (`rag.sh` y `search_readme_openrouter.py`).
3. ✅ Integrar `rag-overrides.json`, `--refresh-files`, `--failure-context` y `--from-feedback` en `project-mapper-simple`.
4. ✅ Crear `analyze_rag_feedback.py` y `eval_rag.py` en `rag-json/scripts/`.
5. ✅ Añadir vista de precisión de `rag-json` en `simulador/agy-tokens.html` + endpoint `GET /api/rag-metrics` en `simulador/agy-tokens-server.js` (con soporte nativo para el esquema `USER_INPUT`/`PLANNER_RESPONSE`/`GENERIC` de Antigravity).
6. ✅ Sincronizar `local/.agents/skills/` y `general/gemini/.gemini/config/agents/{planner,test}.md` hacia `~/.gemini/config/`.
7. ⬜ *(Opcional)* Establecer *baseline* sobre 10–15 sesiones reales cuando se acumulen registros en `.agents/rag-feedback/`.
