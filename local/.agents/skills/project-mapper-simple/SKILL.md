---
name: project-mapper-simple
description: Genera el mapa completo del proyecto (project_map.json) con perfil del stack y resúmenes LLM para ser consultado siempre mediante rag-json.
---

# Project Mapper Simple

Genera `project_map.json` lo más completo posible (símbolos, roles, contratos, dependencias, sinónimos y resúmenes LLM) como índice fuente para **`rag-json`**. No leer `project_map.json` directo al contexto: consultarlo siempre con `rag-json`.

## Paso 1: Perfil del stack con MCP `context7` (1 vez por proyecto o si cambian dependencias)

```bash
python <skill>/scripts/generate_map.py --project . --detect-stack
```

Si `profile_status` es `missing` o `stale`:
1. Reutilizar `.agents/rules/.context7_cache.json` si existe, y consultar MCP `context7` (`resolve-library-id` + `query-docs`) para los 2–4 frameworks principales (roles, entry points, contratos: endpoints, datos, config, DI).
2. Filtrar contra lo que realmente usa el repo y guardar `.agents/rules/mapper-profile.json`:

```json
{
  "profile_version": 1,
  "stack": ["fastapi", "sqlalchemy"],
  "stack_signature": "<stack_signature de --detect-stack>",
  "entry_points": ["app/main.py"],
  "roles": [
    {
      "label": "Router API (FastAPI)",
      "languages": ["python"],
      "path_globs": ["**/routers/**"],
      "filename_suffixes": ["_router"],
      "base_classes": [],
      "content_patterns": ["APIRouter\\s*\\("],
      "priority": 10
    }
  ],
  "contracts": {
    "endpoints": [{"languages": ["python"], "pattern": "@(?:app|router)\\.(?P<method>get|post|put|delete)\\s*\\(\\s*[\"'](?P<value>[^\"']+)[\"']"}],
    "data_access": [{"languages": ["python"], "pattern": "__tablename__\\s*=\\s*[\"'](?P<value>[^\"']+)[\"']"}],
    "config_keys": [{"languages": ["python"], "pattern": "os\\.(?:environ\\.get|getenv)\\s*\\(\\s*[\"'](?P<value>[A-Z0-9_]+)[\"']"}],
    "di_bindings": []
  },
  "synonyms": {
    "inscripcion": ["matriculacion", "alta", "admision"]
  }
}
```

## Paso 2: Generar o actualizar el mapa (incremental por defecto)

```bash
python <skill>/scripts/generate_map.py \
  --project . \
  --output <skill>/resources/project_map.json \
  --llm-summaries
```

Auto-detecta `.agents/rules/mapper-profile.json`, compara contra el mapa previo y `.mapper_state.json` (solo procesa archivos nuevos/modificados/eliminados) y cachea resúmenes por `(modelo, content_hash)` con checkpoints atómicos (modelo default: `deepseek/deepseek-v3.2`). Si no hubo cambios, no reescribe `project_map.json`.

### Flags útiles
- `--llm-summaries` / `--llm-model <id>` / `--llm-min-lines <N>` / `--llm-all` / `--llm-workers <N>`: enriquecimiento semántico incremental con OpenRouter (solo archivos nuevos, modificados o sin resumen).
- `--only-missing-llm`: completa únicamente los resúmenes LLM faltantes sobre un `project_map.json` existente sin re-escanear el repositorio.
- `--refresh-llm`: regenera resúmenes LLM ignorando caché (combinable con `--paths ruta1,ruta2`).
- `--refresh-files ruta1,ruta2`: atajo para invalidar caché y re-enriquecer solo archivos con *misses* o ruido.
- `--failure-context "<texto>"` / `--from-feedback`: inyecta en el prompt LLM el contexto de consultas fallidas (explícito o leído desde `.agents/rag-feedback/`) para mejorar `summary`, `context` y `keywords`.
- **Fuente única de sinónimos:** al generar/actualizar `project_map.json`, el mapper fusiona `metadata.synonyms` preservando `.agents/rules/mapper-profile.json`, `.agents/rules/rag-overrides.json` y sinónimos previos validados (no editar `project_map.json` a mano).
- `--full`: reconstruye el mapa estructural desde cero (conserva caché LLM por hash).
- `--force` / `-f`: ignora `--max-age-hours` manteniendo el modo incremental.
- `--include-lines`: agrega líneas exactas en símbolos.
- `--exclude "<patron>"`: exclusiones glob adicionales (repetible).
- `--profile "<ruta>"`: usa un perfil alternativo al default.
