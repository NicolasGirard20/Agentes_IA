---
name: rag-json
description: Busca archivos, símbolos, contratos y dependencias del proyecto sobre project_map.json mediante RAG híbrido (Qdrant + OpenRouter). Usar siempre como punto de entrada para localizar código.
---

# RAG JSON

Punto de entrada estándar para consultar el proyecto sobre `project_map.json` (generado por `project-mapper-simple`).

## Uso

```bash
# Local:
.agents/skills/rag-json/scripts/rag.sh "<consulta>"
# Global:
~/.gemini/config/skills/rag-json/scripts/rag.sh "<consulta>"
```

```powershell
# Windows (PowerShell):
& "C:\Program Files\Git\bin\bash.exe" .agents/skills/rag-json/scripts/rag.sh "<consulta>"
```

Salida: `` `ruta` — resumen [símbolos] | deps: a.cs, b.cs `` (hasta 5 resultados por defecto con sus dependencias inmediatas) seguido de `[query_id: <id>]`.

## Feedback y overrides locales
- Cada consulta se registra automáticamente en `.agents/rag-feedback/queries.jsonl` (sin tokens de LLM; usar `--no-log` para omitir).
- Ante un **miss claro** (el archivo correcto no apareció y hubo que buscarlo aparte), registrar feedback explícito (no requiere Qdrant ni API key):
  ```powershell
  & "C:\Program Files\Git\bin\bash.exe" .agents/skills/rag-json/scripts/rag.sh --feedback <query_id> --used "archivo1" --missed "archivo2" --reason "faltaba sinónimo"
  ```
- Ajustes por proyecto (sinónimos aprendidos, `skip_prefixes`, pesos y umbrales): `.agents/rules/rag-overrides.json` (fuente única compartida con `project-mapper-simple`).

## Códigos de salida
| Código | Acción |
|---|---|
| 0 | Leer los archivos listados (y sus `deps:` si aplica) con `read_file`. |
| 10 | Qdrant caído: preguntar al usuario si activa el contenedor (`docker start qdrant-local \|\| docker run -d --name qdrant-local -p 6333:6333 -p 6334:6334 qdrant/qdrant`). |
| 11 | Falta `project_map.json`: generarlo con `project-mapper-simple`. |
| 2 | Falta `OPENROUTER_API_KEY`: pedir al usuario que la agregue al `.env` de la raíz. |

## Reglas breves
- Consultar en lenguaje natural; luego leer los archivos devueltos y sus `deps:` con `read_file` sin explorar el árbol manualmente.
- Si se crearon, modificaron o renombraron archivos y no aparecen actualizados, ejecutar `project-mapper-simple` con `--llm-summaries` (actualización incremental automática de estructura y resúmenes; `rag-json` reindexa incrementalmente solo los documentos cambiados, usar `--reindex` solo para reconstrucción total).
- Análisis de métricas y evaluación: `scripts/analyze_rag_feedback.py` y `scripts/eval_rag.py`. Opciones avanzadas (`--top-k`, `--rel-cutoff`, `--no-deps`, `--json`, `--reindex`, `--config`, `--no-log`, `--feedback`): ver [REFERENCE.md](REFERENCE.md).
