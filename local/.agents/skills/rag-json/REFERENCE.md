# Referencia avanzada de rag-json

Solo consultar si el uso básico (`scripts/rag.sh "<consulta>"`) no alcanza.

## Ejecución manual (sin wrapper)
Linux/macOS: `<skill>/.venv/bin/python`. Windows: `<skill>\.venv\Scripts\python.exe`.
Crear venv: `python3 -m venv <skill>/.venv` e instalar: `<skill>/.venv/bin/pip install -r <skill>/requirements.txt`.
Qdrant debe responder en `http://localhost:6333/healthz` (HTTP) y `6334` (gRPC).

```bash
<skill>/.venv/bin/python <skill>/scripts/search_readme_openrouter.py --map <project_map.json> --rag "<consulta>"
```

## Opciones
`rag.sh` pasa cualquier opción al script. Si no se indica `--map` ni formato, autodetecta el mapa y agrega `--rag`.
Raíz del proyecto: si la skill está en `<raíz>/.agents/skills/rag-json`, usa `<raíz>`; si está en la ubicación global (`~/.gemini/config/skills/rag-json`), la busca subiendo desde el directorio actual (`.agents` o `.git`, o `$PWD`).
Variables: `RAG_MAP` (override del mapa), `QDRANT_URL` (def. `http://localhost:6333`).
`OPENROUTER_API_KEY`: variable exportada > `<raíz>/.env` > `scripts/.env` > `~/.gemini/.env`.

| Opción | Descripción | Defecto |
|---|---|---|
| `query` | Consulta en lenguaje natural | Requerido |
| `--map` | Ruta a `project_map.json` | autodetectado |
| `--rag` | Salida compacta de una línea por archivo | por defecto en `rag.sh` |
| `--json` | JSON compacto (sin campos de debug) | `False` |
| `--top-k` | Cantidad máxima de archivos | `5` |
| `--min-score` | Score mínimo combinado (0.0–1.0) | `0.2` |
| `--rel-cutoff` | Descarta resultados con score < rel × score del primero (`0` desactiva) | `0.45` |
| `--no-deps` | Oculta dependencias locales (`deps:`) en salida `--rag` | `False` |
| `--include-meta` | Incluye docs meta (`[arquitectura]`, `[proyecto]`) | `False` |
| `--reindex` | Fuerza reconstruir la colección en Qdrant | `False` |
| `--verbose` | Mensajes informativos en stderr | `False` |
| `--config` | Ruta alternativa a `.agents/rules/rag-overrides.json` | autodetectado |
| `--project-root` | Raíz explícita para overrides y `.agents/rag-feedback/` | autodetectado |
| `--no-log` | Omite registro en `.agents/rag-feedback/queries.jsonl` | `False` |
| `--feedback <id>` | Registra feedback explícito sin Qdrant ni API key (`--used`, `--missed`, `--reason`) | `None` |
| `--embed-model` | Modelo de embeddings en OpenRouter | `openai/text-embedding-3-small` |
| `--host` / `--port` | Host / puerto HTTP de Qdrant | `localhost` / `6333` |

## `rag-overrides.json` (opcional por proyecto)
Ubicación por defecto: `.agents/rules/rag-overrides.json`.
```json
{
  "weights": { "dense": 0.40, "lexical": 0.40, "boost": 0.20, "dense_floor": 0.25 },
  "thresholds": { "top_k": 5, "min_score": 0.20, "rel_cutoff": 0.45 },
  "synonyms": { "inscripcion": ["matriculacion", "alta"] },
  "skip_prefixes": ["legacy/"]
}
```
Precedencia de umbrales: CLI > `rag-overrides.json` > defecto. Precedencia de sinónimos: `TECH_SYNONYMS` + `metadata.synonyms` del mapa + `rag-overrides.json`.

## Feedback, análisis y evaluación
```powershell
# Feedback explícito (Windows, Git Bash):
& "C:\Program Files\Git\bin\bash.exe" <skill>/scripts/rag.sh --feedback <query_id> --used "a.ts" --missed "b.ts" --reason "faltaba sinónimo"

# Reporte automático (cruza queries.jsonl + feedback.jsonl + transcript.jsonl opcional):
python <skill>/scripts/analyze_rag_feedback.py --project . --report RAG_REPORT.md

# Evaluación contra ground truth (con detección de regresiones):
python <skill>/scripts/eval_rag.py --dataset .agents/rag-feedback/eval_queries.jsonl --project . --fail-on-regression
```

## Reindexación
Tras cambios estructurales en `project_map.json`:
```bash
<skill>/scripts/rag.sh --reindex "<consulta>"
```
