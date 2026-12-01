---
name: rag-json
description: Localiza archivos relevantes de un proyecto por consulta en lenguaje natural (RAG híbrido sobre project_map.json con Qdrant y OpenRouter). Usar cuando no se sabe qué archivos implementan algo.
---

# RAG JSON

## Cuándo usar (y descarte temprano)
- Se desconoce qué archivos/módulos implementan una funcionalidad o la consulta es conceptual.
- Hay que identificar dependencias o responsabilidades antes de planificar.

**No usar** (ir directo a `read_file` o `grep`/`Select-String` exacto) si ya se conoce el archivo, el nombre exacto de la clase/símbolo, o se busca una extensión puntual.

## Uso

```bash
# Local:
.agents/skills/rag-json/scripts/rag.sh "<consulta en lenguaje natural>"
# Global:
~/.gemini/config/skills/rag-json/scripts/rag.sh "<consulta en lenguaje natural>"
```

```powershell
# En Windows (PowerShell), usar Git Bash:
& "C:\Program Files\Git\bin\bash.exe" .agents/skills/rag-json/scripts/rag.sh "<consulta en lenguaje natural>"
```

Salida: `` `ruta` — resumen [símbolos] | deps: a.cs, b.cs ``. Por defecto devuelve hasta 5 resultados con sus dependencias locales inmediatas.

## Códigos de salida
| Código | Acción |
|---|---|
| 0 | Leer los archivos listados (y sus `deps:` si aplica) con `read_file`. |
| 10 | Qdrant caído: **preguntar al usuario** si activa el contenedor (`docker start qdrant-local \|\| docker run -d --name qdrant-local -p 6333:6333 -p 6334:6334 qdrant/qdrant`). |
| 11 | Falta `project_map.json`: generarlo completo (sin `--light`) con `project-mapper-simple`. |
| 2 | Falta `OPENROUTER_API_KEY`: pedir al usuario que la agregue al `.env` de la raíz. |

## Flujo eficiente y reglas
- **Consulta conceptual:** evitar mezclar códigos o columnas exactas (ej. `ADMIN_FORM_INSCR`) dentro de la consulta semántica; usar lenguaje natural (`--top-k 5` en arquitecturas multicapa como .NET/MVC).
- **Expansión controlada en 2 pasos:** tras `rag-json`, revisar primero los archivos devueltos y sus `deps:` antes de usar `grep`/`Select-String` solo sobre símbolos concretos descubiertos. No explorar el árbol manualmente.
- **Frescura del mapa:** si se crearon o renombraron archivos y `rag-json` no los encuentra, regenerar con `project-mapper-simple --force` (sin `--light`) y reindexar con `rag.sh --reindex "<consulta>"`.
- Opciones avanzadas (`--top-k`, `--rel-cutoff`, `--no-deps`, `--json`, `--reindex`): ver [REFERENCE.md](REFERENCE.md) solo si hace falta.
