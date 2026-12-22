"""Optional LLM semantic enricher with content-hash caching (pure Python stdlib).

Calls OpenRouter chat completions (default: deepseek/deepseek-v3.2) to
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
from typing import Any, Callable, Dict, List, Optional, Sequence, Set, Tuple, Union

DEFAULT_LLM_MODEL = "deepseek/deepseek-v3.2"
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


def _build_prompt(
    item: Dict[str, Any],
    content: str,
    stack_hint: Sequence[str] = (),
    failure_hints: Sequence[str] = (),
) -> str:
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
    hints_block = ""
    if failure_hints:
        clean_hints = "; ".join(_clip(h, 120) for h in failure_hints[:5] if h)
        if clean_hints:
            hints_block = (
                f"\nContexto de búsquedas fallidas (misses previos): {clean_hints}\n"
                "Si el código realmente implementa esos conceptos, incluí términos buscables equivalentes en summary, business_context y domain_keywords (no inventes funcionalidades).\n"
            )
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
        f"{hints_block}"
        "Código:\n"
        f"```\n{snippet}\n```"
    )


def _summarize_one(
    item: Dict[str, Any],
    content: str,
    model: str,
    api_key: str,
    stack_hint: Sequence[str],
    failure_hints: Sequence[str] = (),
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
                "content": _build_prompt(item, content, stack_hint, failure_hints),
            },
        ],
    }
    response = _post_openrouter(payload, api_key)
    choices = response.get("choices") or []
    if not choices:
        return None
    message = choices[0].get("message") or {}
    return _parse_llm_json(message.get("content", ""))


def qualifies_for_llm(
    item: Dict[str, Any],
    min_lines: int = 20,
    summarize_all: bool = False,
) -> bool:
    """Return True when a file entry is eligible for LLM enrichment."""
    lang = str(item.get("language", "")).lower()
    size_lines = int(item.get("size_lines", 0))
    return (size_lines >= 5) if summarize_all else (lang in CODE_LANGUAGES and size_lines >= min_lines)


def has_valid_llm_summary(item: Dict[str, Any], model: str) -> bool:
    """Return True when an item already carries an LLM summary for (model, content_hash)."""
    meta = item.get("llm_summary")
    content_hash = item.get("content_hash", "")
    if not isinstance(meta, dict) or not content_hash:
        return False
    return (
        meta.get("model") == model
        and meta.get("content_hash") == content_hash
        and bool(item.get("summary"))
    )


def _apply_enrichment(
    item: Dict[str, Any],
    enriched: Dict[str, Any],
    model: Optional[str] = None,
) -> None:
    if enriched.get("summary"):
        item["summary"] = enriched["summary"]
    if enriched.get("business_context"):
        biz = enriched["business_context"]
        existing_ctx = item.get("context", "")
        if not existing_ctx:
            item["context"] = _clip(biz, 1200)
        elif existing_ctx.startswith(biz) or biz in existing_ctx:
            item["context"] = _clip(existing_ctx, 1200)
        else:
            combined = f"{biz} {existing_ctx}".strip()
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
    if model and item.get("content_hash"):
        item["llm_summary"] = {
            "model": model,
            "content_hash": item["content_hash"],
        }


def _load_cache(cache_path: Path) -> Dict[str, Any]:
    if not cache_path.is_file():
        return {}
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_cache(cache_path: Path, cache: Dict[str, Any]) -> None:
    tmp_path = cache_path.with_name(f".{cache_path.name}.{os.getpid()}.tmp")
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path.write_text(json.dumps(cache, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp_path, cache_path)
    except OSError as exc:
        print(f"[llm-enricher] Aviso: no se pudo guardar caché en {cache_path}: {exc}", file=sys.stderr)
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass


def hydrate_cache_from_items(
    cache: Dict[str, Any],
    items: Sequence[Dict[str, Any]],
    model: str,
) -> int:
    """Seed missing cache entries from existing map items that already carry valid LLM metadata."""
    added = 0
    prefix = f"{model}::"
    for item in items:
        if not has_valid_llm_summary(item, model):
            continue
        path = item.get("path", "")
        content_hash = item.get("content_hash", "")
        if not path or not content_hash:
            continue
        cache_key = f"{prefix}{path}"
        existing = cache.get(cache_key)
        if isinstance(existing, dict) and existing.get("hash") == content_hash and existing.get("data"):
            continue
        cache[cache_key] = {
            "hash": content_hash,
            "data": {
                "summary": item.get("summary", ""),
                "business_context": item.get("context", ""),
                "domain_keywords": list(item.get("keywords", []))[:12],
            },
        }
        added += 1
    return added


def enrich_files_with_llm(
    items_with_content: Sequence[Tuple[Dict[str, Any], Union[str, Callable[[], str]]]],
    cache_path: Path,
    project_path: Path,
    model: str = DEFAULT_LLM_MODEL,
    min_lines: int = 20,
    summarize_all: bool = False,
    max_workers: int = 4,
    api_key: Optional[str] = None,
    stack_hint: Sequence[str] = (),
    refresh: bool = False,
    target_paths: Optional[Set[str]] = None,
    active_paths: Optional[Set[str]] = None,
    seed_items: Sequence[Dict[str, Any]] = (),
    checkpoint_every: int = 5,
    failure_hints: Optional[Dict[str, List[str]]] = None,
) -> Dict[str, int]:
    """Enrich qualifying file entries in-place using cached OpenRouter LLM calls."""
    stats = {"cached": 0, "generated": 0, "skipped": 0, "failed": 0}
    cache = _load_cache(cache_path)
    cache_dirty = False

    if seed_items:
        if hydrate_cache_from_items(cache, seed_items, model) > 0:
            cache_dirty = True

    prefix = f"{model}::"
    hash_index: Dict[str, Dict[str, Any]] = {}
    if not refresh:
        for k, v in cache.items():
            if k.startswith(prefix) and isinstance(v, dict) and v.get("hash") and v.get("data"):
                hash_index.setdefault(str(v["hash"]), v["data"])

    pending: List[Tuple[Dict[str, Any], str, str]] = []

    for item, content_or_loader in items_with_content:
        path = item.get("path", "")
        content_hash = item.get("content_hash", "")

        if not qualifies_for_llm(item, min_lines=min_lines, summarize_all=summarize_all):
            stats["skipped"] += 1
            continue

        if target_paths is not None and path not in target_paths:
            if has_valid_llm_summary(item, model):
                stats["cached"] += 1
            else:
                stats["skipped"] += 1
            continue

        cache_key = f"{prefix}{path}"

        if not refresh and has_valid_llm_summary(item, model):
            if not isinstance(cache.get(cache_key), dict) or cache[cache_key].get("hash") != content_hash:
                if hydrate_cache_from_items(cache, (item,), model) > 0:
                    cache_dirty = True
            stats["cached"] += 1
            continue

        if not refresh:
            cached_entry = cache.get(cache_key)
            if isinstance(cached_entry, dict) and cached_entry.get("hash") == content_hash and cached_entry.get("data"):
                _apply_enrichment(item, cached_entry["data"], model=model)
                stats["cached"] += 1
                continue

            reused_data = hash_index.get(content_hash) if content_hash else None
            if reused_data:
                _apply_enrichment(item, reused_data, model=model)
                cache[cache_key] = {"hash": content_hash, "data": reused_data}
                cache_dirty = True
                stats["cached"] += 1
                continue

        content = content_or_loader() if callable(content_or_loader) else content_or_loader
        pending.append((item, content, cache_key))

    if active_paths is not None:
        stale_keys = [
            k for k in cache.keys()
            if k.startswith(prefix) and k[len(prefix):] not in active_paths
        ]
        for k in stale_keys:
            del cache[k]
            cache_dirty = True

    if not pending:
        if cache_dirty:
            _save_cache(cache_path, cache)
        return stats

    resolved_key = resolve_openrouter_api_key(project_path, api_key)
    if not resolved_key:
        print(
            "[llm-enricher] Aviso: falta OPENROUTER_API_KEY; se omite el enriquecimiento LLM y se conservan los resúmenes heurísticos.",
            file=sys.stderr,
        )
        if cache_dirty:
            _save_cache(cache_path, cache)
        stats["failed"] += len(pending)
        return stats

    workers = max(1, min(int(max_workers), 8))
    checkpoint_step = max(1, int(checkpoint_every))
    unsaved = 0
    print(
        f"[llm-enricher] Generando resúmenes con {model} para {len(pending)} archivo(s) (workers={workers})...",
        file=sys.stderr,
    )

    try:
        with ThreadPoolExecutor(max_workers=workers) as executor:
            future_map = {
                executor.submit(
                    _summarize_one,
                    item,
                    content,
                    model,
                    resolved_key,
                    stack_hint,
                    (failure_hints or {}).get(item.get("path", ""), ()),
                ): (item, cache_key)
                for item, content, cache_key in pending
            }
            for future in as_completed(future_map):
                item, cache_key = future_map[future]
                try:
                    result = future.result()
                    if result:
                        _apply_enrichment(item, result, model=model)
                        cache[cache_key] = {"hash": item.get("content_hash", ""), "data": result}
                        stats["generated"] += 1
                        unsaved += 1
                        cache_dirty = True
                        if unsaved >= checkpoint_step:
                            _save_cache(cache_path, cache)
                            unsaved = 0
                            cache_dirty = False
                    else:
                        stats["failed"] += 1
                except Exception as exc:
                    print(f"[llm-enricher] Error resumiendo {item.get('path')}: {exc}", file=sys.stderr)
                    stats["failed"] += 1
    finally:
        if cache_dirty:
            _save_cache(cache_path, cache)

    return stats
