from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import math
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
import uuid
from collections import Counter
from pathlib import Path

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

np = None
QdrantClient = None
models = None


def _ensure_search_deps() -> None:
    """Importa dependencias pesadas solo al buscar/indexar (permite --feedback con stdlib)."""
    global np, QdrantClient, models
    if np is not None and QdrantClient is not None and models is not None:
        return
    import numpy as _np
    from qdrant_client import QdrantClient as _QdrantClient, models as _models

    np = _np
    QdrantClient = _QdrantClient
    models = _models


def load_dotenv(path: Path = Path(__file__).with_name(".env")) -> None:
    """Carga variables simples KEY=VALUE del archivo .env si existe."""
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, separator, value = line.partition("=")
        key = key.strip()
        if not separator or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            continue
        if key in os.environ:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        os.environ[key] = value


def find_project_root() -> Path:
    """Raíz del proyecto: padre de `.agents` si es local, o raíz desde CWD si la skill es global."""
    home = Path.home()
    here = Path(__file__).absolute()
    for parent in here.parents:
        if parent.name == ".agents" and parent.parent != home:
            return parent.parent

    cwd = Path.cwd().absolute()
    for candidate in (cwd, *cwd.parents):
        if (candidate != home and (candidate / ".agents").is_dir()) or (candidate / ".git").exists():
            return candidate
    return cwd


def find_default_map_path(project_root: Path) -> str:
    """Busca project_map.json en las ubicaciones estándar del proyecto."""
    env_map = os.environ.get("RAG_MAP", "").strip()
    if env_map:
        return env_map
    candidates = [
        project_root / ".agents" / "skills" / "project-mapper-simple" / "resources" / "project_map.json",
        project_root / ".agents" / "skills" / "project-mapper" / "resources" / "project_map.json",
        project_root / ".agents" / "project_map.json",
        project_root / "project_map.json",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return str(candidates[0])


PROJECT_ROOT = find_project_root()
DEFAULT_MAP_PATH = find_default_map_path(PROJECT_ROOT)

# Prioridad: variable ya exportada > .env de la raíz del proyecto > scripts/.env > ~/.gemini/.env
for _env in (PROJECT_ROOT / ".env", Path(__file__).with_name(".env"), Path.home() / ".gemini" / ".env"):
    load_dotenv(_env)

# Configuraciones por defecto
OPENROUTER_EMBED_URL = "https://openrouter.ai/api/v1/embeddings"
DEFAULT_EMBED_MODEL = "openai/text-embedding-3-small"
DEFAULT_EMBED_BATCH = 64
OPENROUTER_TIMEOUT = 60.0
OPENROUTER_MAX_RETRIES = 3
OPENROUTER_TITLE = "project-map-search"
OPENROUTER_REFERER = os.environ.get("OPENROUTER_REFERER", "http://localhost")

DENSE_FLOOR = 0.25
W_DENSE = 0.40
W_LEXICAL = 0.40
W_BOOST = 0.20

DEFAULT_OVERRIDES_REL = Path(".agents") / "rules" / "rag-overrides.json"
DEFAULT_FEEDBACK_DIR_REL = Path(".agents") / "rag-feedback"
QUERIES_LOG_NAME = "queries.jsonl"
FEEDBACK_LOG_NAME = "feedback.jsonl"
MAX_LOG_LINES = 1000
MAX_LOG_ROTATE_AT = 1200

_SECRET_PATTERNS = (
    re.compile(r"\bsk-[A-Za-z0-9_-]{12,}\b"),
    re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._-]{16,}"),
    re.compile(r"(?i)(api[_-]?key\s*[:=]\s*)['\"]?[A-Za-z0-9._-]{12,}['\"]?"),
)


def _utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _normalize_rel_path(path_str: str) -> str:
    return str(path_str).strip().replace("\\", "/").lstrip("./")


def _split_csv_list(values: list[str] | None) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in values or []:
        for part in str(raw).split(","):
            norm = _normalize_rel_path(part)
            if norm and norm not in seen:
                seen.add(norm)
                out.append(norm)
    return out


def _sanitize_query_text(query: str, max_len: int = 240) -> str:
    cleaned = " ".join(str(query or "").split())
    for rx in _SECRET_PATTERNS:
        if rx.groups:
            cleaned = rx.sub(r"\1[REDACTED]", cleaned)
        else:
            cleaned = rx.sub("[REDACTED]", cleaned)
    return cleaned if len(cleaned) <= max_len else cleaned[: max_len - 1].rstrip() + "…"


def resolve_target_project_root(map_path: str | None = None, explicit_root: str | None = None) -> Path:
    """Determina la raíz del proyecto para overrides y rag-feedback (soporta skill global)."""
    if explicit_root:
        return Path(explicit_root).resolve()
    if map_path:
        mp = Path(map_path).resolve()
        home = Path.home().resolve()
        for parent in mp.parents:
            if parent.name == ".agents" and parent.parent != home:
                return parent.parent
        return mp.parent
    return PROJECT_ROOT


def load_rag_overrides(project_root: Path, config_path: str | None = None) -> dict:
    """Carga overrides opcionales por proyecto (.agents/rules/rag-overrides.json o --config)."""
    target = Path(config_path).resolve() if config_path else (project_root / DEFAULT_OVERRIDES_REL)
    if not target.is_file():
        return {}
    try:
        data = json.loads(target.read_text(encoding="utf-8-sig"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError) as exc:
        info(f"Aviso: no se pudo leer {target}: {exc}")
        return {}


def _merge_synonyms(base: dict[str, list[str]], extra: dict | None) -> dict[str, list[str]]:
    merged: dict[str, list[str]] = {
        str(k).strip().lower(): [str(v).strip().lower() for v in vals if str(v).strip()]
        for k, vals in (base or {}).items()
        if isinstance(vals, list) and str(k).strip()
    }
    if not isinstance(extra, dict):
        return merged
    for k, vals in extra.items():
        key = str(k).strip().lower()
        if not key or not isinstance(vals, list):
            continue
        cur = list(merged.get(key, []))
        seen = set(cur)
        for v in vals:
            item = str(v).strip().lower()
            if item and item not in seen:
                seen.add(item)
                cur.append(item)
        if cur:
            merged[key] = cur
    return merged


def _make_query_id(query: str) -> str:
    seed = f"{time.time_ns()}:{os.getpid()}:{query}"
    return hashlib.sha1(seed.encode("utf-8", errors="ignore")).hexdigest()[:10]


def _append_jsonl_with_rotation(log_path: Path, record: dict, keep_lines: int = MAX_LOG_LINES) -> None:
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
        if log_path.stat().st_size > 256_000:
            lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
            if len(lines) > MAX_LOG_ROTATE_AT:
                tmp = log_path.with_name(f".{log_path.name}.{os.getpid()}.tmp")
                tmp.write_text("\n".join(lines[-keep_lines:]) + "\n", encoding="utf-8")
                os.replace(tmp, log_path)
    except OSError as exc:
        info(f"Aviso: no se pudo escribir log {log_path}: {exc}")


def record_query_log(
    project_root: Path,
    query_id: str,
    query: str,
    project_name: str,
    results: list[dict],
    top_k: int,
    min_score: float,
    rel_cutoff: float,
) -> Path:
    returned = [str(r.get("file", "")) for r in results if r.get("file")]
    returned_set = set(returned)
    deps_returned: list[str] = []
    for r in results:
        for dep in (r.get("depends_on") or []) + (r.get("dependents") or []):
            dep_str = str(dep or "")
            if dep_str and dep_str not in returned_set and dep_str not in deps_returned:
                deps_returned.append(dep_str)
    record = {
        "ts": _utc_now_iso(),
        "query_id": query_id,
        "project": project_name,
        "query": _sanitize_query_text(query),
        "returned": returned,
        "deps_returned": deps_returned[:30],
        "scores": [
            {
                "file": r.get("file"),
                "score": r.get("score"),
                "dense": r.get("dense"),
                "lexical": r.get("lexical"),
                "boost": r.get("boost"),
                "rrf": r.get("rrf"),
            }
            for r in results
        ],
        "top_k": top_k,
        "min_score": min_score,
        "rel_cutoff": rel_cutoff,
        "hit_count": len(returned),
    }
    log_path = project_root / DEFAULT_FEEDBACK_DIR_REL / QUERIES_LOG_NAME
    _append_jsonl_with_rotation(log_path, record)
    return log_path


def record_explicit_feedback(
    project_root: Path,
    query_id: str,
    used: list[str],
    missed: list[str],
    reason: str = "",
) -> Path:
    record = {
        "ts": _utc_now_iso(),
        "query_id": query_id.strip(),
        "used": used,
        "missed": missed,
        "reason": _sanitize_query_text(reason, max_len=300),
    }
    log_path = project_root / DEFAULT_FEEDBACK_DIR_REL / FEEDBACK_LOG_NAME
    _append_jsonl_with_rotation(log_path, record)
    return log_path

# Filtros universales por defecto (agnósticos al proyecto)
DEFAULT_SKIP_PREFIXES = (
    ".git/",
    "node_modules/",
    "venv/",
    ".venv/",
    "__pycache__/",
    ".next/",
    "dist/",
    "build/",
    "coverage/",
    "packages/",
    "bin/",
    "obj/",
    ".vs/",
    ".agents/",
    ".idea/",
    ".vscode/",
)

DEFAULT_SKIP_EXTENSIONS = (
    ".docx", ".xlsx", ".xls", ".pdf", ".png", ".jpg", ".jpeg", ".gif",
    ".webp", ".svg", ".ico", ".zip", ".tar", ".gz", ".woff", ".woff2", ".ttf", ".otf",
    ".eot", ".mp4", ".webm", ".lock", ".min.js", ".min.css", ".map",
    ".nupkg", ".pdb", ".exe", ".dll", ".xdt", ".transform",
)

DEFAULT_SKIP_BASENAMES = {
    ".gitignore", ".ds_store", "thumbs.db", ".env", ".env.local",
    "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "poetry.lock"
}

# Stopwords estándar de desarrollo y búsqueda (español e inglés)
STOPWORDS = {
    "que", "cual", "cuales", "como", "donde", "quien", "quienes", "cuando",
    "los", "las", "del", "por", "para", "con", "una", "uno", "unos", "unas",
    "este", "esta", "estos", "estas", "ese", "esa", "esos", "esas", "aquel",
    "son", "ser", "estan", "hay", "mas", "muy", "todo", "todos", "toda",
    "todas", "tambien", "pero", "sin", "sobre", "entre", "desde", "hasta",
    "cuanto", "cuantos", "me", "te", "se", "lo", "la", "el", "un", "al", "e",
    "y", "o", "u", "a", "de", "en", "es", "su", "sus", "mi",
    "the", "and", "for", "with", "this", "that", "from", "are", "was",
    "how", "what", "where", "who", "which", "when", "why", "not", "you",
    "your", "our", "has", "have", "had", "can", "will", "would", "should",
    "dime", "dame", "muestra", "muestro", "haz", "hacer", "necesito",
    "quiero", "podrias", "puede", "deberia", "existe", "existen", "tiene",
}

GENERIC_WORDS = {
    "get", "set", "new", "use", "add", "del", "delete", "remove", "create",
    "update", "list", "find", "load", "save", "fetch", "make", "build", "edit",
    "show", "hide", "open", "close", "init", "render", "handle", "check",
    "calc", "process", "run", "start", "main", "data", "validar", "obtener",
}

# Sinónimos técnicos universales de desarrollo de software
TECH_SYNONYMS = {
    "auth": ["autenticacion", "authentication", "login", "sesion", "session", "jwt", "token", "password", "clave"],
    "autenticacion": ["auth", "login", "sesion", "session", "jwt", "token"],
    "sesion": ["session", "auth"],
    "session": ["sesion", "auth"],
    "usuario": ["user", "account", "profile"],
    "user": ["usuario", "account", "profile"],
    "db": ["database", "base_datos", "sql", "prisma", "schema", "model", "modelo"],
    "database": ["db", "sql", "prisma", "schema"],
    "config": ["configuration", "settings", "ajustes", "env", "options"],
    "configuracion": ["config", "settings", "options"],
    "test": ["prueba", "spec", "testing"],
    "prueba": ["test", "spec"],
    "ruta": ["route", "path", "endpoint", "url", "api"],
    "route": ["ruta", "endpoint", "path", "api"],
    "api": ["endpoint", "route", "handler", "controller"],
    "servicio": ["service"],
    "service": ["servicio"],
    "controlador": ["controller", "handler"],
    "controller": ["controlador", "handler"],
    "cliente": ["client"],
    "servidor": ["server"],
    "error": ["exception", "fallo", "err"],
    "log": ["registro", "logger", "historial"],
    "doc": ["documentacion", "readme", "guide"],
    "modelo": ["model", "entity", "entidad", "dto"],
    "vista": ["view", "razor", "cshtml", "component"],
    "view": ["vista", "razor", "cshtml"],
    "repositorio": ["repository", "dao", "data"],
    "dao": ["repository", "repositorio", "data"],
    "viewmodel": ["dto", "model", "vista"],
    "dto": ["model", "viewmodel", "entity"],
    "entidad": ["entity", "model", "modelo"],
    "entity": ["entidad", "model", "modelo"],
}

CAMEL_BOUNDARY = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
NON_ALNUM = re.compile(r"[^\w]+")

VERBOSE = False
DEBUG_FIELDS = {"dense", "lexical", "boost", "rrf", "matched_tokens", "matched_symbols", "imports", "exports"}


def info(msg: str) -> None:
    """Mensajes informativos a stderr, solo con --verbose (ahorra tokens al agente)."""
    if VERBOSE:
        print(msg, file=sys.stderr)


def _safe_slug(name: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_]+", "_", name.strip().lower()).strip("_")
    return slug or "project"


def _get_file_hash(filepath: str) -> str:
    return hashlib.sha256(Path(filepath).read_bytes()).hexdigest()


def normalize_text(text: str) -> str:
    text = unicodedata.normalize("NFKD", text)
    text = "".join(c for c in text if not unicodedata.combining(c))
    return text.lower()


def _strip_accents(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(c for c in decomposed if not unicodedata.combining(c))


def _stem(tok: str) -> str:
    if len(tok) > 4 and tok.endswith("es"):
        return tok[:-2]
    if len(tok) > 3 and tok.endswith("s"):
        return tok[:-1]
    return tok


def tokenize(text: str, stems: bool = True) -> list[str]:
    if not text:
        return []
    # Separar límites CamelCase/PascalCase antes de pasar a minúsculas
    deaccented = _strip_accents(text)
    spaced = CAMEL_BOUNDARY.sub(" ", deaccented).lower()
    words = NON_ALNUM.sub(" ", spaced).split()
    tokens = []
    for w in words:
        if len(w) <= 1 or w in STOPWORDS:
            continue
        tokens.append(w)
        if stems:
            st = _stem(w)
            if st != w and len(st) > 2 and st not in STOPWORDS:
                tokens.append(st)
    return tokens


def expand_query_tokens(tokens: list[str], custom_synonyms: dict[str, list[str]] | None = None) -> list[str]:
    out = list(tokens)
    synonyms_map = dict(TECH_SYNONYMS)
    if custom_synonyms:
        synonyms_map.update(custom_synonyms)

    for tok in tokens:
        for syn in synonyms_map.get(tok, []):
            out.append(syn)
            # Buscar también por stem
            st = _stem(syn)
            if st != syn:
                out.append(st)
    return list(dict.fromkeys(out))


def token_index(token: str) -> int:
    return int(hashlib.md5(token.encode("utf-8")).hexdigest()[:8], 16) % 1_000_000 + 1


def is_junk_path(path: str, extra_skip_prefixes: tuple[str, ...] = ()) -> bool:
    p = path.replace("\\", "/").strip().lower()
    name = Path(p).name
    if name in DEFAULT_SKIP_BASENAMES:
        return True
    all_prefixes = DEFAULT_SKIP_PREFIXES + extra_skip_prefixes
    if any(p.startswith(pref) or f"/{pref}" in f"/{p}" for pref in all_prefixes):
        return True
    return any(p.endswith(ext) for ext in DEFAULT_SKIP_EXTENSIONS)


def extract_symbols(entry: dict) -> list[str]:
    """Extrae nombres de funciones, clases, métodos y exportaciones tolerando formato string u objeto."""
    names = []
    for item in entry.get("functions", []):
        name = item.get("name") if isinstance(item, dict) else item
        if name and isinstance(name, str):
            names.append(name.strip())
    for item in entry.get("classes", []):
        if isinstance(item, dict):
            name = item.get("name")
            if name and isinstance(name, str):
                names.append(name.strip())
            for m in item.get("methods", []) or []:
                if isinstance(m, str) and m.strip():
                    names.append(m.strip())
        elif isinstance(item, str) and item.strip():
            names.append(item.strip())
    for item in entry.get("exports", []):
        name = item.get("name") if isinstance(item, dict) else item
        if name and isinstance(name, str):
            names.append(name.strip())
    return list(dict.fromkeys(n for n in names if n))


def extract_docstrings(entry: dict) -> str:
    """Extrae docstrings de clases y funciones de una entrada del mapa."""
    docs = []
    for group in ("classes", "functions"):
        for item in entry.get(group, []):
            if isinstance(item, dict) and item.get("docstring"):
                name = item.get("name", "")
                doc = str(item["docstring"]).strip()
                docs.append(f"{name}: {doc}" if name else doc)
    return " | ".join(docs[:10])


def extract_contracts_text(entry: dict) -> str:
    """Aplana el campo contracts (endpoints, data_access, config_keys, di_bindings) a texto."""
    contracts = entry.get("contracts")
    if not isinstance(contracts, dict) or not contracts:
        return ""
    labels = {
        "endpoints": "endpoints",
        "data_access": "datos",
        "config_keys": "config",
        "di_bindings": "di",
    }
    parts = []
    for key, label in labels.items():
        vals = contracts.get(key)
        if isinstance(vals, list) and vals:
            parts.append(f"{label}: {', '.join(str(v) for v in vals[:12])}")
    return " | ".join(parts)


def _doc_fingerprint(entry: dict, depends_on: list[str], dependents: list[str]) -> str:
    """Hash estable por documento para habilitar reindexado incremental en Qdrant."""
    payload = {
        "content_hash": entry.get("content_hash", ""),
        "role": entry.get("role", ""),
        "summary": entry.get("summary", ""),
        "context": entry.get("context", ""),
        "keywords": entry.get("keywords", []),
        "contracts": entry.get("contracts", {}),
        "depends_on": depends_on,
        "dependents": dependents,
    }
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:24]


def flatten_file_entry(
    file_entry: dict,
    dependents: list[str] | None = None,
    depends_on: list[str] | None = None,
) -> str:
    """Convierte una entrada de archivo en un texto estructurado y rico para embeddings."""
    path = file_entry.get("path", "")
    role = file_entry.get("role", "")
    summary = file_entry.get("summary", "Sin resumen")
    context = file_entry.get("context", "")
    keywords = file_entry.get("keywords", [])
    language = file_entry.get("language", "desconocido")
    symbols = extract_symbols(file_entry)
    docstrings = extract_docstrings(file_entry)
    contracts_text = extract_contracts_text(file_entry)
    imports = file_entry.get("imports", [])
    complexity = file_entry.get("complexity", "")

    parts = [
        f"Archivo: {path}",
        f"Nombre: {Path(path).stem}",
        f"Lenguaje: {language}",
    ]
    if role:
        parts.append(f"Rol: {role}")
    parts.append(f"Resumen: {summary}")
    if context:
        parts.append(f"Contexto: {context}")
    if contracts_text:
        parts.append(f"Contratos: {contracts_text}")
    if keywords:
        parts.append(f"Palabras clave: {', '.join(str(k) for k in keywords[:20])}")
    if symbols:
        parts.append(f"Símbolos (funciones/clases/exports): {', '.join(symbols[:30])}")
    if docstrings:
        parts.append(f"Documentación de símbolos: {docstrings}")
    if imports:
        parts.append(f"Importaciones: {', '.join(imports[:25])}")
    if depends_on:
        parts.append(f"Depende de: {', '.join(depends_on[:10])}")
    if dependents:
        parts.append(f"Utilizado por: {', '.join(dependents[:10])}")
    if complexity:
        parts.append(f"Complejidad: {complexity}")

    return "\n".join(parts)


def build_meta_docs(data: dict) -> list[dict]:
    """Genera documentos de contexto meta sobre la arquitectura general del proyecto de forma dinámica."""
    docs = []
    project = data.get("project_name", "Proyecto")
    arch = data.get("architecture", {}) or {}

    # Generación dinámica para cualquier categoría de arquitectura existente en el mapa
    for category_name, items in arch.items():
        if not items or not isinstance(items, list):
            continue
        readable_title = category_name.replace("_", " ").title()
        if category_name == "all_directories":
            summary = f"Directorios principales del proyecto {project}: {', '.join(items[:20])}"
        else:
            summary = f"Componentes de {readable_title} en {project}: {', '.join(items)}"

        docs.append({
            "path": f"[arquitectura] {readable_title}",
            "language": "meta",
            "size_lines": len(items),
            "summary": summary,
            "imports": [],
            "exports": [],
            "classes": [],
            "functions": items if all(isinstance(x, str) for x in items) else [],
            "complexity": "low",
        })

    # Resumen global del proyecto
    docs.append({
        "path": f"[proyecto] {project}",
        "language": "meta",
        "size_lines": data.get("total_files", 0),
        "summary": (
            f"Visión general del proyecto {project}: {data.get('total_files', '?')} archivos, "
            f"{data.get('total_symbols', '?')} símbolos analizados."
        ),
        "imports": [],
        "exports": [],
        "classes": [],
        "functions": [project],
        "complexity": "low",
    })
    return docs


def compute_idf(docs_tokens: list[list[str]]) -> dict[str, float]:
    n_docs = len(docs_tokens)
    if n_docs == 0:
        return {}
    df = Counter()
    for toks in docs_tokens:
        df.update(set(toks))
    return {t: math.log(max(1.0, n_docs) / max(1.0, n)) for t, n in df.items()}


def sparse_from_fields(fields: dict[str, list[str]], idf: dict[str, float]) -> models.SparseVector:
    tf = Counter()
    weights = {"symbols": 4, "path": 3, "contracts": 3, "context": 2, "summary": 2, "imports": 1, "depends_on": 1, "dependents": 1}
    for name, toks in fields.items():
        w = weights.get(name, 1)
        for tok in toks:
            tf[tok] += w

    idx_values: dict[int, float] = {}
    for tok, freq in tf.items():
        weight = idf.get(tok, 1.0)
        effective = freq if freq <= 1.0 else 1.0 + math.log(freq)
        idx = token_index(tok)
        idx_values[idx] = idx_values.get(idx, 0.0) + effective * weight

    if not idx_values:
        return models.SparseVector(indices=[0], values=[0.0])
    sorted_items = sorted(idx_values.items())
    return models.SparseVector(
        indices=[idx for idx, _ in sorted_items],
        values=[val for _, val in sorted_items],
    )


def _openrouter_post(payload: dict, headers: dict) -> dict:
    body = json.dumps(payload).encode("utf-8")
    last_err: Exception | None = None
    for attempt in range(OPENROUTER_MAX_RETRIES):
        request = urllib.request.Request(OPENROUTER_EMBED_URL, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=OPENROUTER_TIMEOUT) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:500]
            last_err = RuntimeError(f"OpenRouter HTTP {exc.code}: {detail}")
            if exc.code in {429, 500, 502, 503, 529} and attempt < OPENROUTER_MAX_RETRIES - 1:
                time.sleep(2.0 ** attempt)
                continue
            raise last_err from exc
        except urllib.error.URLError as exc:
            last_err = RuntimeError(f"Error conectando a OpenRouter: {exc.reason}")
            if attempt < OPENROUTER_MAX_RETRIES - 1:
                time.sleep(2.0 ** attempt)
                continue
            raise last_err from exc
    raise last_err or RuntimeError("Fallo desconocido al contactar OpenRouter.")


def embed_texts(
    texts: list[str],
    model: str = DEFAULT_EMBED_MODEL,
    api_key: str = "",
    batch_size: int = DEFAULT_EMBED_BATCH,
) -> list[np.ndarray]:
    if not texts:
        return []
    if not api_key:
        raise RuntimeError("Falta OPENROUTER_API_KEY (variable de entorno o --api-key).")

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "HTTP-Referer": OPENROUTER_REFERER,
        "X-Title": OPENROUTER_TITLE,
    }
    vectors: list[np.ndarray] = []
    batch_size = max(1, batch_size)
    total_batches = math.ceil(len(texts) / batch_size)

    for batch_num, start in enumerate(range(0, len(texts), batch_size), start=1):
        batch = texts[start:start + batch_size]
        if total_batches > 1:
            info(f"Embeddings ({batch_num}/{total_batches}): {len(batch)} textos...")
        data = _openrouter_post({"model": model, "input": batch, "encoding_format": "float"}, headers)
        items = data.get("data") or []
        for item in sorted(items, key=lambda d: d.get("index", 0)):
            vec = np.asarray(item["embedding"], dtype=np.float32)
            norm = float(np.linalg.norm(vec))
            vectors.append(vec / norm if norm > 0.0 else vec)
    return vectors


class ProjectMapEngine:
    def __init__(
        self,
        map_path: str = "project_map.json",
        collection: str | None = None,
        host: str = "localhost",
        port: int = 6333,
        embed_model: str = DEFAULT_EMBED_MODEL,
        embed_batch: int = DEFAULT_EMBED_BATCH,
        api_key: str | None = None,
        extra_skip_prefixes: tuple[str, ...] = (),
        overrides: dict | None = None,
    ):
        _ensure_search_deps()
        self.map_path = map_path
        self.host = host
        self.port = port
        self.embed_model = embed_model
        self.embed_batch = embed_batch
        self.api_key = api_key or os.environ.get("OPENROUTER_API_KEY", "")
        self.overrides = overrides if isinstance(overrides, dict) else {}

        ov_weights = self.overrides.get("weights") if isinstance(self.overrides.get("weights"), dict) else {}
        self.w_dense = float(ov_weights.get("dense", W_DENSE))
        self.w_lexical = float(ov_weights.get("lexical", W_LEXICAL))
        self.w_boost = float(ov_weights.get("boost", W_BOOST))
        self.dense_floor = float(ov_weights.get("dense_floor", DENSE_FLOOR))

        ov_skip = tuple(
            p.replace("\\", "/").strip().lower()
            for p in (self.overrides.get("skip_prefixes") or [])
            if isinstance(p, str) and p.strip()
        )
        self.extra_skip_prefixes = tuple(dict.fromkeys(ov_skip + tuple(extra_skip_prefixes)))
        self.client = QdrantClient(host=self.host, port=self.port)

        self.data = self._load_data(map_path)
        self.project_name = self.data.get("project_name", "proyecto")
        self.collection_name = collection or f"pm_{_safe_slug(self.project_name)}"
        map_syns = self.data.get("metadata", {}).get("synonyms", {})
        ov_syns = self.overrides.get("synonyms", {})
        self.custom_synonyms = _merge_synonyms(map_syns, ov_syns)
        self._idf: dict[str, float] | None = None

    def _load_data(self, path_str: str) -> dict:
        p = Path(path_str)
        if not p.exists():
            raise FileNotFoundError(f"No se encontró '{path_str}'.")
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise ValueError(f"JSON inválido en '{path_str}': {exc}") from exc

    def _state_file_path(self) -> Path:
        cache_dir = Path.home() / ".cache" / "project_map_search"
        cache_dir.mkdir(parents=True, exist_ok=True)
        return cache_dir / f"state_{self.collection_name}.json"

    def _build_selected_and_fields(
        self, skip_junk: bool = True
    ) -> tuple[list[dict], dict[str, list[str]], list[dict[str, list[str]]]]:
        files = self.data.get("files", [])
        dep_graph = self.data.get("dependency_graph", {}) or {}
        dependents_map: dict[str, list[str]] = {}
        for src, targets in dep_graph.items():
            for tgt in targets:
                dependents_map.setdefault(tgt, []).append(src)

        selected = []
        for entry in files:
            path = entry.get("path", "")
            if skip_junk and is_junk_path(path, self.extra_skip_prefixes):
                continue
            selected.append(entry)

        selected.extend(build_meta_docs(self.data))

        fields_list = []
        for entry in selected:
            path = entry.get("path", "")
            deps = sorted(dependents_map.get(path, []))
            depends_on = sorted(dep_graph.get(path, []))
            rich_context = " ".join([
                entry.get("role", ""),
                entry.get("context", ""),
                " ".join(str(k) for k in entry.get("keywords", [])),
                extract_docstrings(entry),
            ])
            fields_list.append({
                "path": tokenize(path),
                "symbols": tokenize(" ".join(extract_symbols(entry))),
                "contracts": tokenize(extract_contracts_text(entry)),
                "context": tokenize(rich_context),
                "summary": tokenize(entry.get("summary", "")),
                "imports": tokenize(" ".join(entry.get("imports", []))),
                "depends_on": tokenize(" ".join(depends_on)),
                "dependents": tokenize(" ".join(deps)),
            })
        return selected, dependents_map, dep_graph, fields_list

    def index(self, force: bool = False, skip_junk: bool = True) -> None:
        file_hash = _get_file_hash(self.map_path)
        state_file = self._state_file_path()
        state = {}
        if state_file.exists():
            try:
                state = json.loads(state_file.read_text(encoding="utf-8"))
            except Exception:
                pass

        SCHEMA_VERSION = 3
        collection_exists = self.client.collection_exists(self.collection_name)
        if (
            not force
            and collection_exists
            and state.get("map_hash") == file_hash
            and state.get("model") == self.embed_model
            and state.get("schema_version") == SCHEMA_VERSION
        ):
            cached_idf = state.get("idf")
            if isinstance(cached_idf, dict) and cached_idf:
                self._idf = cached_idf
            info(f"Colección '{self.collection_name}' al día (sin cambios en {self.map_path}).")
            return

        selected, dependents_map, dep_graph, fields_list = self._build_selected_and_fields(skip_junk=skip_junk)
        if not selected:
            print("No hay documentos para indexar.", file=sys.stderr)
            return

        all_doc_tokens = [sorted(set(sum(f.values(), []))) for f in fields_list]
        idf = compute_idf(all_doc_tokens)
        self._idf = idf

        doc_hashes: dict[str, str] = {}
        for entry in selected:
            path = entry.get("path", "")
            deps = sorted(dependents_map.get(path, []))
            depends_on = sorted(dep_graph.get(path, []))
            doc_hashes[path] = _doc_fingerprint(entry, depends_on, deps)

        can_incremental = (
            not force
            and collection_exists
            and state.get("model") == self.embed_model
            and state.get("schema_version") == SCHEMA_VERSION
            and isinstance(state.get("doc_hashes"), dict)
        )

        def _make_point(entry: dict, fields: dict[str, list[str]], vec: np.ndarray) -> models.PointStruct:
            path = entry.get("path", "")
            deps = sorted(dependents_map.get(path, []))
            depends_on = sorted(dep_graph.get(path, []))
            point_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{self.project_name}:{path}"))
            return models.PointStruct(
                id=point_id,
                vector={
                    "dense": vec.tolist(),
                    "sparse": sparse_from_fields(fields, idf),
                },
                payload={
                    "project": self.project_name,
                    "file": path,
                    "language": entry.get("language", "unknown"),
                    "role": entry.get("role", ""),
                    "summary": entry.get("summary", ""),
                    "context": entry.get("context", ""),
                    "keywords": entry.get("keywords", []),
                    "contracts": entry.get("contracts", {}),
                    "docstrings": extract_docstrings(entry),
                    "imports": entry.get("imports", []),
                    "exports": [x.get("name") if isinstance(x, dict) else x for x in entry.get("exports", [])],
                    "functions": [x.get("name") if isinstance(x, dict) else x for x in entry.get("functions", [])],
                    "classes": [x.get("name") if isinstance(x, dict) else x for x in entry.get("classes", [])],
                    "complexity": entry.get("complexity", ""),
                    "size_lines": entry.get("size_lines", 0),
                    "depends_on": depends_on,
                    "dependents": deps,
                },
            )

        if can_incremental:
            old_hashes: dict[str, str] = state["doc_hashes"]
            changed_indices = [
                idx
                for idx, entry in enumerate(selected)
                if old_hashes.get(entry.get("path", "")) != doc_hashes.get(entry.get("path", ""))
            ]
            removed_paths = [p for p in old_hashes if p not in doc_hashes]

            if changed_indices or removed_paths:
                print(
                    f"Reindexado incremental en '{self.collection_name}': "
                    f"{len(changed_indices)} actualizados, {len(removed_paths)} eliminados...",
                    file=sys.stderr,
                )
            if changed_indices:
                texts = [
                    flatten_file_entry(
                        selected[i],
                        sorted(dependents_map.get(selected[i].get("path", ""), [])),
                        sorted(dep_graph.get(selected[i].get("path", ""), [])),
                    )
                    for i in changed_indices
                ]
                vectors = embed_texts(texts, model=self.embed_model, api_key=self.api_key, batch_size=self.embed_batch)
                points = [
                    _make_point(selected[i], fields_list[i], vec)
                    for i, vec in zip(changed_indices, vectors)
                ]
                for i in range(0, len(points), 64):
                    self.client.upsert(collection_name=self.collection_name, points=points[i:i + 64], wait=True)

            if removed_paths:
                removed_ids = [
                    str(uuid.uuid5(uuid.NAMESPACE_URL, f"{self.project_name}:{p}"))
                    for p in removed_paths
                ]
                self.client.delete(
                    collection_name=self.collection_name,
                    points_selector=models.PointIdsList(points=removed_ids),
                    wait=True,
                )

            state_file.write_text(
                json.dumps({
                    "schema_version": SCHEMA_VERSION,
                    "map_hash": file_hash,
                    "model": self.embed_model,
                    "project": self.project_name,
                    "points": len(selected),
                    "doc_hashes": doc_hashes,
                    "idf": idf,
                }, indent=2),
                encoding="utf-8",
            )
            return

        print(
            f"Indexando proyecto '{self.project_name}' en colección '{self.collection_name}' "
            f"({len(selected)} documentos)...",
            file=sys.stderr,
        )

        texts = [
            flatten_file_entry(
                entry,
                sorted(dependents_map.get(entry.get("path", ""), [])),
                sorted(dep_graph.get(entry.get("path", ""), [])),
            )
            for entry in selected
        ]

        vectors = embed_texts(texts, model=self.embed_model, api_key=self.api_key, batch_size=self.embed_batch)
        dim = int(len(vectors[0]))

        if collection_exists:
            self.client.delete_collection(self.collection_name)

        self.client.create_collection(
            collection_name=self.collection_name,
            vectors_config={"dense": models.VectorParams(size=dim, distance=models.Distance.COSINE)},
            sparse_vectors_config={"sparse": models.SparseVectorParams(index=models.SparseIndexParams(on_disk=False))},
        )

        points = [_make_point(entry, fields, vec) for entry, fields, vec in zip(selected, fields_list, vectors)]

        for i in range(0, len(points), 64):
            self.client.upsert(collection_name=self.collection_name, points=points[i:i + 64], wait=True)

        state_file.write_text(
            json.dumps({
                "schema_version": SCHEMA_VERSION,
                "map_hash": file_hash,
                "model": self.embed_model,
                "project": self.project_name,
                "points": len(points),
                "doc_hashes": doc_hashes,
                "idf": idf,
            }, indent=2),
            encoding="utf-8",
        )
        print(f"Indexación completada: {len(points)} puntos guardados en '{self.collection_name}'.", file=sys.stderr)

    def _query_idf(self) -> dict[str, float]:
        if self._idf is not None:
            return self._idf

        state_file = self._state_file_path()
        state = {}
        if state_file.exists():
            try:
                state = json.loads(state_file.read_text(encoding="utf-8"))
                cached_idf = state.get("idf")
                if isinstance(cached_idf, dict) and cached_idf and state.get("map_hash") == _get_file_hash(self.map_path):
                    self._idf = cached_idf
                    return self._idf
            except Exception:
                pass

        _, _, _, fields_list = self._build_selected_and_fields(skip_junk=True)
        all_doc_tokens = [sorted(set(sum(f.values(), []))) for f in fields_list]
        self._idf = compute_idf(all_doc_tokens)

        if state_file.exists() and isinstance(state, dict) and state:
            try:
                state["idf"] = self._idf
                state_file.write_text(json.dumps(state, indent=2), encoding="utf-8")
            except Exception:
                pass

        return self._idf

    def search(
        self,
        query: str,
        top_k: int = 5,
        min_score: float = 0.2,
        include_meta: bool = False,
        rel_cutoff: float = 0.45,
    ) -> list[dict]:
        query = query.strip()
        if not query:
            return []

        if not self.client.collection_exists(self.collection_name):
            info(f"Colección '{self.collection_name}' no existe. Indexando...")
            self.index(force=True)

        primary_tokens = tokenize(query, stems=False)
        primary_lower = {t.lower() for t in primary_tokens}
        raw_lower = {w.lower() for w in NON_ALNUM.sub(" ", _strip_accents(query)).split() if len(w) > 1}
        exact_terms = primary_lower | raw_lower
        primary_set = set(primary_tokens) | {_stem(t) for t in primary_tokens}
        query_tokens = expand_query_tokens(tokenize(query), self.custom_synonyms)

        idf = self._query_idf()
        query_sparse = sparse_from_fields({"q": query_tokens}, idf)

        query_dense = embed_texts([query], model=self.embed_model, api_key=self.api_key, batch_size=1)[0]

        limit = max(top_k * 5, 20)
        res = self.client.query_points(
            collection_name=self.collection_name,
            prefetch=[
                models.Prefetch(query=query_dense.tolist(), using="dense", limit=limit),
                models.Prefetch(query=query_sparse, using="sparse", limit=limit),
            ],
            query=models.FusionQuery(fusion=models.Fusion.RRF),
            limit=limit,
            with_payload=True,
            with_vectors=["dense"],
        )

        results = []
        for pt in res.points:
            payload = pt.payload or {}
            dense_vec = np.asarray(pt.vector["dense"], dtype=np.float32)
            cosine = float(np.dot(dense_vec, query_dense))
            dense_norm = max(0.0, min(1.0, (cosine - self.dense_floor) / max(1e-6, 1.0 - self.dense_floor)))

            # Puntuación léxica (incluye symbols, path, contracts, context, summary, imports y dependents)
            doc_symbols = set(tokenize(" ".join(payload.get("functions", []) + payload.get("classes", []) + payload.get("exports", []))))
            doc_path = set(tokenize(payload.get("file", "")))
            doc_contracts = set(tokenize(extract_contracts_text(payload)))
            doc_context = set(tokenize(" ".join([
                payload.get("role", ""),
                payload.get("context", ""),
                " ".join(str(k) for k in payload.get("keywords", [])),
                payload.get("docstrings", ""),
            ])))
            doc_summary = set(tokenize(payload.get("summary", "")))
            doc_imports = set(tokenize(" ".join(payload.get("imports", []))))
            doc_depends_on = set(tokenize(" ".join(payload.get("depends_on", []))))
            doc_dependents = set(tokenize(" ".join(payload.get("dependents", []))))

            lex_score = 0.0
            matched = []
            for tok in query_tokens:
                w = 1.0 if tok in primary_set else 0.5
                if tok in GENERIC_WORDS:
                    w *= 0.4
                if tok in doc_symbols:
                    lex_score += 3.5 * w
                    matched.append(tok)
                elif tok in doc_path:
                    lex_score += 3.0 * w
                    matched.append(tok)
                elif tok in doc_contracts:
                    lex_score += 3.0 * w
                    matched.append(tok)
                elif tok in doc_context:
                    lex_score += 2.0 * w
                    matched.append(tok)
                elif tok in doc_summary:
                    lex_score += 1.5 * w
                    matched.append(tok)
                elif tok in doc_imports or tok in doc_depends_on or tok in doc_dependents:
                    lex_score += 1.0 * w
                    matched.append(tok)

            lex_norm = min(1.0, lex_score / (max(1, len(primary_tokens)) * 3.5))

            # Boost exacto para nombres de archivos y símbolos (funciones, clases y exports)
            boost = 0.0
            boost_hits = []
            file_name = Path(payload.get("file", "")).stem.lower()
            if file_name and file_name in exact_terms:
                boost = 0.8
                boost_hits.append(f"archivo {file_name}")
            else:
                symbol_groups = (
                    ("función", payload.get("functions", [])),
                    ("clase", payload.get("classes", [])),
                    ("export", payload.get("exports", [])),
                )
                for label, items in symbol_groups:
                    hit = next(
                        (s for s in items if isinstance(s, str) and s.lower() in exact_terms),
                        None,
                    )
                    if hit is not None:
                        boost = max(boost, 0.7)
                        boost_hits.append(f"{label} {hit}")
                        break

            final = self.w_dense * dense_norm + self.w_lexical * lex_norm + self.w_boost * boost
            results.append({
                "file": payload.get("file"),
                "score": round(final, 4),
                "dense": round(cosine, 4),
                "lexical": round(lex_norm, 4),
                "boost": round(boost, 4),
                "rrf": round(float(pt.score or 0.0), 4),
                "summary": payload.get("summary", ""),
                "language": payload.get("language", ""),
                "functions": payload.get("functions", []),
                "classes": payload.get("classes", []),
                "exports": payload.get("exports", []),
                "imports": payload.get("imports", []),
                "depends_on": payload.get("depends_on", []),
                "dependents": payload.get("dependents", []),
                "matched_tokens": sorted(set(matched)),
                "matched_symbols": boost_hits,
            })

        results.sort(key=lambda r: (r["score"], r["rrf"], r["dense"]), reverse=True)
        if not include_meta:
            results = [r for r in results if r["language"] != "meta"]
        results = [r for r in results if r["score"] >= min_score]
        if results and rel_cutoff > 0:
            floor = results[0]["score"] * rel_cutoff
            results = [r for r in results if r["score"] >= floor]
        return results[:top_k]


def _clip(text: str, limit: int) -> str:
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def format_rag_context(results: list[dict], project_name: str, include_deps: bool = True) -> str:
    """Genera contexto compacto (una línea por archivo) para inyectar en prompts de LLM."""
    if not results:
        return f"Sin resultados relevantes en '{project_name}'."

    listed_files = {r.get("file") for r in results}
    lines = []
    for r in results:
        symbols = [str(s) for s in (r.get("classes") or []) + (r.get("functions") or [])][:3]
        line = f"- `{r['file']}` — {_clip(r.get('summary', ''), 120)}"
        if symbols:
            line += f" [{', '.join(symbols)}]"
        if include_deps:
            neighbors = []
            for dep in (r.get("depends_on") or []) + (r.get("dependents") or []):
                if dep and dep not in listed_files and dep not in neighbors:
                    neighbors.append(dep)
                    if len(neighbors) >= 3:
                        break
            if neighbors:
                line += f" | deps: {', '.join(neighbors)}"
        lines.append(line)
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Búsqueda semántica híbrida (denso + sparse) y RAG sobre cualquier project_map.json con Qdrant."
    )
    parser.add_argument("query", nargs="*", help="Consulta en lenguaje natural")
    parser.add_argument("--top-k", type=int, default=None, help="Cantidad de resultados (def: 5 o rag-overrides.json)")
    parser.add_argument("--min-score", type=float, default=None, help="Umbral mínimo de score combinado (def: 0.2 o rag-overrides.json)")
    parser.add_argument("--rel-cutoff", type=float, default=None, help="Descarta resultados con score < rel*score_top (def: 0.45 o rag-overrides.json; 0 desactiva)")
    parser.add_argument("--no-deps", action="store_true", help="Oculta dependencias locales (deps:) en salida --rag")
    parser.add_argument("--include-meta", action="store_true", help="Incluye docs meta ([arquitectura]/[proyecto])")
    parser.add_argument("--verbose", action="store_true", help="Muestra mensajes informativos en stderr")
    parser.add_argument("--map", dest="map_path", default=DEFAULT_MAP_PATH, help="Ruta al archivo project_map.json (def: <raíz>/.agents/skills/project-mapper/resources/project_map.json)")
    parser.add_argument("--project-root", dest="project_root", default=None, help="Raíz del proyecto para overrides y rag-feedback")
    parser.add_argument("--config", dest="config_path", default=None, help="Ruta alternativa a rag-overrides.json")
    parser.add_argument("--collection", default=None, help="Nombre de colección (def: derivado de project_name)")
    parser.add_argument("--reindex", action="store_true", help="Fuerza la reindexación")
    parser.add_argument("--include-all", action="store_true", help="Incluye archivos filtrados por ruido")
    parser.add_argument("--json", action="store_true", help="Salida en formato JSON")
    parser.add_argument("--rag", action="store_true", help="Salida formateada en Markdown para contexto de LLM")
    parser.add_argument("--interactive", "-i", action="store_true", help="Modo interactivo")
    parser.add_argument("--host", default="localhost", help="Host de Qdrant (def: localhost)")
    parser.add_argument("--port", type=int, default=6333, help="Puerto de Qdrant (def: 6333)")
    parser.add_argument("--embed-model", default=DEFAULT_EMBED_MODEL, help=f"Modelo de OpenRouter (def: {DEFAULT_EMBED_MODEL})")
    parser.add_argument("--embed-batch", type=int, default=DEFAULT_EMBED_BATCH, help="Batch size de embeddings (def: 64)")
    parser.add_argument("--api-key", default=None, help="API key de OpenRouter")
    parser.add_argument("--skip-prefix", action="append", default=[], help="Prefijos adicionales a ignorar (repetible)")
    parser.add_argument("--no-log", action="store_true", help="No registra la consulta en .agents/rag-feedback/queries.jsonl")
    parser.add_argument("--feedback", default=None, help="Registra feedback explícito para un query_id (no requiere Qdrant ni API key)")
    parser.add_argument("--used", action="append", default=[], help="Archivos devueltos útiles (repetible o separados por comas)")
    parser.add_argument("--missed", action="append", default=[], help="Archivos correctos que faltaron (repetible o separados por comas)")
    parser.add_argument("--reason", default="", help="Motivo del feedback (ej. 'faltaba sinónimo')")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    global VERBOSE
    VERBOSE = args.verbose

    target_root = resolve_target_project_root(args.map_path, args.project_root)

    # Fast-path: registrar feedback explícito sin Qdrant ni OpenRouter
    if args.feedback is not None:
        qid = str(args.feedback).strip()
        if not qid:
            print("ERROR: --feedback requiere un query_id válido.", file=sys.stderr)
            return 1
        used_list = _split_csv_list(args.used)
        missed_list = _split_csv_list(args.missed)
        log_path = record_explicit_feedback(target_root, qid, used_list, missed_list, args.reason)
        print(f"Feedback registrado para {qid} en {log_path}")
        return 0

    overrides = load_rag_overrides(target_root, args.config_path)
    ov_thresh = overrides.get("thresholds") if isinstance(overrides.get("thresholds"), dict) else {}
    top_k = args.top_k if args.top_k is not None else int(ov_thresh.get("top_k", 5))
    min_score = args.min_score if args.min_score is not None else float(ov_thresh.get("min_score", 0.2))
    rel_cutoff = args.rel_cutoff if args.rel_cutoff is not None else float(ov_thresh.get("rel_cutoff", 0.45))
    disable_log = args.no_log or os.environ.get("RAG_NO_LOG", "").strip() in {"1", "true", "yes"}

    api_key = args.api_key or os.environ.get("OPENROUTER_API_KEY", "")
    if not api_key:
        print(f"ERROR: Falta OPENROUTER_API_KEY. Definila en {PROJECT_ROOT / '.env'} (o exportala / --api-key).", file=sys.stderr)
        return 2

    try:
        engine = ProjectMapEngine(
            map_path=args.map_path,
            collection=args.collection,
            host=args.host,
            port=args.port,
            embed_model=args.embed_model,
            embed_batch=args.embed_batch,
            api_key=api_key,
            extra_skip_prefixes=tuple(args.skip_prefix),
            overrides=overrides,
        )
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    # Asegurar indexación
    try:
        engine.index(force=args.reindex, skip_junk=not args.include_all)
    except Exception as exc:
        print(f"ERROR indexando: {exc}", file=sys.stderr)
        return 1

    def run_query(q: str):
        query_id = _make_query_id(q)
        results = engine.search(
            q,
            top_k=top_k,
            min_score=min_score,
            include_meta=args.include_meta,
            rel_cutoff=rel_cutoff,
        )
        if not disable_log:
            record_query_log(
                project_root=target_root,
                query_id=query_id,
                query=q,
                project_name=engine.project_name,
                results=results,
                top_k=top_k,
                min_score=min_score,
                rel_cutoff=rel_cutoff,
            )
        if args.json:
            slim = [{k: v for k, v in r.items() if k not in DEBUG_FIELDS} for r in results]
            print(json.dumps(
                {"query_id": query_id, "query": q, "project": engine.project_name, "results": slim},
                ensure_ascii=False, separators=(",", ":"),
            ))
        elif args.rag:
            print(format_rag_context(results, engine.project_name, include_deps=not args.no_deps))
            print(f"[query_id: {query_id}]")
        else:
            print(f'\nConsulta: "{q}" (Proyecto: {engine.project_name} | query_id: {query_id})')
            print("=" * 72)
            if not results:
                print("No se encontraron resultados relevantes.")
                print("=" * 72)
                return
            for i, r in enumerate(results, start=1):
                print(f"[{i}] Score: {r['score']:.4f} | Archivo: {r['file']}")
                print(f"    (denso: {r['dense']:.4f}, léxico: {r['lexical']:.2f}, boost: {r['boost']:.2f})")
                print(f"  Resumen: {r['summary']}")
                if r["functions"]:
                    print(f"  Funciones: {', '.join(str(f) for f in r['functions'][:6])}")
                if r["classes"]:
                    print(f"  Clases: {', '.join(str(c) for c in r['classes'][:4])}")
                if r["dependents"]:
                    print(f"  Usado por: {', '.join(str(d) for d in r['dependents'][:4])}")
                print("-" * 72)

    query_str = " ".join(args.query).strip()
    if query_str:
        run_query(query_str)
        return 0

    if args.interactive or (not args.query and sys.stdin.isatty()):
        print(f"Búsqueda sobre '{engine.project_name}'. Escribe 'salir' para terminar.")
        while True:
            try:
                user_q = input("\nPregunta: ").strip()
                if not user_q or user_q.lower() in {"salir", "exit", "quit"}:
                    break
                run_query(user_q)
            except (KeyboardInterrupt, EOFError):
                break
        return 0

    parser.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
