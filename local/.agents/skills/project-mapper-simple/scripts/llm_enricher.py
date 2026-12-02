"""Optional LLM semantic enricher with content-hash caching (pure Python stdlib).

Calls OpenRouter chat completions (default: deepseek/deepseek-flash-latest) to
generate domain-level summaries, business context, and keywords for source files
while caching results by (model, path, content_hash).
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

DEFAULT_LLM_MODEL = "deepseek/deepseek-flash-latest"
OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions"
OPENROUTER_TIMEOUT = 45.0
OPENROUTER_MAX_RETRIES = 3

CODE_LANGUAGES = {
    "python", "javascript", "typescript", "jsx", "tsx", "csharp",
    "razor", "html", "sql", "powershell", "shell", "vb",
    "go", "rust", "java", "kotlin", "ruby", "php", "cpp", "c", "swift",
}


def _clip(text: str, limit: int) -> str:
    cleaned = " ".join(str(text or "").split())
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: limit - 1].rstrip() + "…"


def _read_dotenv_key(env_path: Path, key_name: str = "OPENROUTER_API_KEY") -> str:
    if not env_path.is_file():
        return ""
    try:
        for raw_line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[7:].lstrip()
            k, sep, v = line.partition("=")
            if sep and k.strip() == key_name:
                val = v.strip()
                if len(val) >= 2 and val[0] == val[-1] and val[0] in {"'", '"'}:
                    val = val[1:-1]
                return val
    except OSError:
        return ""
    return ""


def resolve_openrouter_api_key(project_path: Path, explicit_key: Optional[str] = None) -> str:
    """Resolve OPENROUTER_API_KEY from explicit arg, env, project .env, or ~/.gemini/.env."""
    if explicit_key and explicit_key.strip():
        return explicit_key.strip()
    env_val = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if env_val:
        return env_val
    for candidate in (project_path / ".env", Path.home() / ".gemini" / ".env"):
        val = _read_dotenv_key(candidate)
        if val:
            return val
    return ""


def _post_openrouter(payload: Dict[str, Any], api_key: str) -> Dict[str, Any]:
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "HTTP-Referer": os.environ.get("OPENROUTER_REFERER", "http://localhost"),
        "X-Title": "project-mapper-simple",
    }
    body = json.dumps(payload).encode("utf-8")
    last_err: Optional[Exception] = None
    for attempt in range(OPENROUTER_MAX_RETRIES):
        req = urllib.request.Request(OPENROUTER_CHAT_URL, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=OPENROUTER_TIMEOUT) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:300]
            last_err = RuntimeError(f"OpenRouter HTTP {exc.code}: {detail}")
            if exc.code in {429, 500, 502, 503, 529} and attempt < OPENROUTER_MAX_RETRIES - 1:
                time.sleep(2.0 ** attempt)
                continue
            raise last_err from exc
        except urllib.error.URLError as exc:
            last_err = RuntimeError(f"Error de red OpenRouter: {exc.reason}")
            if attempt < OPENROUTER_MAX_RETRIES - 1:
                time.sleep(2.0 ** attempt)
                continue
            raise last_err from exc
    raise last_err or RuntimeError("Fallo desconocido llamando a OpenRouter.")


def _parse_llm_json(raw_text: str) -> Optional[Dict[str, Any]]:
    text = (raw_text or "").strip()
    if not text:
        return None
    fenced = re.search(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", text, re.IGNORECASE)
    if fenced:
        text = fenced.group(1).strip()
    else:
        brace = re.search(r"(\{[\s\S]*\})", text)
        if brace:
            text = brace.group(1).strip()
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None

    summary = _clip(parsed.get("summary", ""), 240)
    business_context = _clip(parsed.get("business_context", ""), 550)
    raw_kw = parsed.get("domain_keywords", [])
    domain_keywords: List[str] = []
    if isinstance(raw_kw, list):
        seen = set()
        for k in raw_kw:
            val = _clip(str(k), 50)
            if val and val.lower() not in seen:
                seen.add(val.lower())
                domain_keywords.append(val)
                if len(domain_keywords) >= 12:
                    break

    if not summary and not business_context:
        return None
    return {
        "summary": summary,
        "business_context": business_context,
        "domain_keywords": domain_keywords,
    }


def _build_prompt(item: Dict[str, Any], content: str, stack_hint: Sequence[str] = ()) -> str:
    symbols: List[str] = []
    for c in item.get("classes", [])[:8]:
        name = c.get("name") if isinstance(c, dict) else str(c)
        if name:
            symbols.append(name)
    for f in item.get("functions", [])[:15]:
        name = f.get("name") if isinstance(f, dict) else str(f)
        if name:
            symbols.append(name)

    contracts = item.get("contracts") or {}
    contracts_line = json.dumps(contracts, ensure_ascii=False) if contracts else "ninguno"
    snippet = content[:4000]
    if len(content) > 4000:
        snippet += "\n... [truncado] ..."

    stack_line = ", ".join(stack_hint[:8]) if stack_hint else "no especificado"
    return (
        "Analizá el siguiente archivo de código para indexarlo en un buscador RAG semántico.\n"
        "Respondé ÚNICAMENTE con un objeto JSON válido (sin texto adicional) con estas claves:\n"
        '- "summary": 1 oración concisa en español describiendo la responsabilidad principal de negocio/técnica.\n'
        '- "business_context": 2-3 oraciones en español explicando qué flujo/reglas implementa, entradas/salidas clave y con qué colabora.\n'
        '- "domain_keywords": lista de 4 a 10 términos de dominio o conceptos buscables (en español/inglés según el código, sin repetir nombres genéricos como get/set).\n\n'
        f"Stack del proyecto: {stack_line}\n"
        f"Archivo: {item.get('path')}\n"
        f"Lenguaje: {item.get('language')} | Rol: {item.get('role')}\n"
        f"Símbolos principales: {', '.join(symbols[:20]) or 'ninguno'}\n"
        f"Contratos detectados: {contracts_line}\n"
        "Código:\n"
        f"```\n{snippet}\n```"
    )


def _summarize_one(
    item: Dict[str, Any],
    content: str,
    model: str,
    api_key: str,
    stack_hint: Sequence[str],
) -> Optional[Dict[str, Any]]:
    payload = {
        "model": model,
        "temperature": 0.1,
        "max_tokens": 380,
        "messages": [
            {
                "role": "system",
                "content": "Sos un arquitecto de software que genera metadatos semánticos concisos y precisos en formato JSON estricto.",
            },
            {
                "role": "user",
                "content": _build_prompt(item, content, stack_hint),
            },
        ],
    }
    response = _post_openrouter(payload, api_key)
    choices = response.get("choices") or []
    if not choices:
        return None
    message = choices[0].get("message") or {}
    return _parse_llm_json(message.get("content", ""))


def _apply_enrichment(item: Dict[str, Any], enriched: Dict[str, Any]) -> None:
    if enriched.get("summary"):
        item["summary"] = enriched["summary"]
    if enriched.get("business_context"):
        existing_ctx = item.get("context", "")
        combined = f"{enriched['business_context']} {existing_ctx}".strip()
        item["context"] = _clip(combined, 1200)
    if enriched.get("domain_keywords"):
        existing_kw = list(item.get("keywords", []))
        merged: List[str] = []
        seen = set()
        for kw in list(enriched["domain_keywords"]) + existing_kw:
            val = str(kw).strip()
            if val and val.lower() not in seen:
                seen.add(val.lower())
                merged.append(val)
                if len(merged) >= 30:
                    break
        item["keywords"] = merged


def _load_cache(cache_path: Path) -> Dict[str, Any]:
    if not cache_path.is_file():
        return {}
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_cache(cache_path: Path, cache: Dict[str, Any]) -> None:
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_text(json.dumps(cache, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    except OSError as exc:
        print(f"[llm-enricher] Aviso: no se pudo guardar caché en {cache_path}: {exc}", file=sys.stderr)


def enrich_files_with_llm(
    items_with_content: Sequence[Tuple[Dict[str, Any], str]],
    cache_path: Path,
    project_path: Path,
    model: str = DEFAULT_LLM_MODEL,
    min_lines: int = 20,
    summarize_all: bool = False,
    max_workers: int = 4,
    api_key: Optional[str] = None,
    stack_hint: Sequence[str] = (),
) -> Dict[str, int]:
    """Enrich qualifying file entries in-place using cached OpenRouter LLM calls."""
    stats = {"cached": 0, "generated": 0, "skipped": 0, "failed": 0}
    cache = _load_cache(cache_path)
    pending: List[Tuple[Dict[str, Any], str, str]] = []

    for item, content in items_with_content:
        path = item.get("path", "")
        lang = str(item.get("language", "")).lower()
        size_lines = int(item.get("size_lines", 0))
        content_hash = item.get("content_hash", "")

        qualifies = (size_lines >= 5) if summarize_all else (lang in CODE_LANGUAGES and size_lines >= min_lines)
        if not qualifies:
            stats["skipped"] += 1
            continue

        cache_key = f"{model}::{path}"
        cached_entry = cache.get(cache_key)
        if isinstance(cached_entry, dict) and cached_entry.get("hash") == content_hash and cached_entry.get("data"):
            _apply_enrichment(item, cached_entry["data"])
            stats["cached"] += 1
            continue

        pending.append((item, content, cache_key))

    if not pending:
        return stats

    resolved_key = resolve_openrouter_api_key(project_path, api_key)
    if not resolved_key:
        print(
            "[llm-enricher] Aviso: falta OPENROUTER_API_KEY; se omite el enriquecimiento LLM y se conservan los resúmenes heurísticos.",
            file=sys.stderr,
        )
        stats["failed"] += len(pending)
        return stats

    workers = max(1, min(int(max_workers), 8))
    print(
        f"[llm-enricher] Generando resúmenes con {model} para {len(pending)} archivo(s) (workers={workers})...",
        file=sys.stderr,
    )

    with ThreadPoolExecutor(max_workers=workers) as executor:
        future_map = {
            executor.submit(_summarize_one, item, content, model, resolved_key, stack_hint): (item, cache_key)
            for item, content, cache_key in pending
        }
        for future in as_completed(future_map):
            item, cache_key = future_map[future]
            try:
                result = future.result()
                if result:
                    _apply_enrichment(item, result)
                    cache[cache_key] = {"hash": item.get("content_hash", ""), "data": result}
                    stats["generated"] += 1
                else:
                    stats["failed"] += 1
            except Exception as exc:
                print(f"[llm-enricher] Error resumiendo {item.get('path')}: {exc}", file=sys.stderr)
                stats["failed"] += 1

    if stats["generated"] > 0:
        _save_cache(cache_path, cache)
    return stats
