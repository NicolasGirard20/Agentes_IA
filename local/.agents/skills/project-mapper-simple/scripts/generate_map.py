#!/usr/bin/env python3
"""Generate a rich, modular structural map of a source project.

Pure Python stdlib (dependency-free). Supports Python, JavaScript/TypeScript,
C# (.cs), Razor/HTML (.cshtml/.html), SQL (.sql), PowerShell (.ps1), Markdown,
and XML/JSON configuration files.
"""

import argparse
import copy
import fnmatch
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Set, Tuple, Union

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from extractors import build_summary_and_context, extract_file_info, infer_role
from llm_enricher import DEFAULT_LLM_MODEL, enrich_files_with_llm, has_valid_llm_summary, qualifies_for_llm
from profile import MapperProfile, detect_stack

MAPPER_VERSION = "4.2.0"
STATE_VERSION = 1

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


LANGUAGE_MAP = {
    ".py": "python",
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".ts": "typescript",
    ".jsx": "jsx",
    ".tsx": "tsx",
    ".cs": "csharp",
    ".ashx": "csharp",
    ".asmx": "csharp",
    ".cshtml": "razor",
    ".razor": "razor",
    ".aspx": "razor",
    ".ascx": "razor",
    ".master": "razor",
    ".vue": "razor",
    ".svelte": "razor",
    ".html": "html",
    ".htm": "html",
    ".sql": "sql",
    ".ps1": "powershell",
    ".psm1": "powershell",
    ".sh": "shell",
    ".bash": "shell",
    ".zsh": "shell",
    ".bat": "batch",
    ".cmd": "batch",
    ".md": "markdown",
    ".config": "xml",
    ".xml": "xml",
    ".csproj": "xml",
    ".vbproj": "xml",
    ".props": "xml",
    ".targets": "xml",
    ".nuspec": "xml",
    ".resx": "xml",
    ".sln": "sln",
    ".vb": "vb",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "config_text",
    ".ini": "config_text",
    ".cfg": "config_text",
    ".prisma": "schema",
    ".graphql": "schema",
    ".gql": "schema",
    ".proto": "schema",
    ".json": "json",
    ".css": "css",
    ".scss": "css",
    ".go": "go",
    ".rs": "rust",
    ".java": "java",
    ".kt": "kotlin",
    ".rb": "ruby",
    ".php": "php",
    ".cpp": "cpp",
    ".c": "c",
    ".swift": "swift",
}


class FileWalker:
    """Walk source files while applying default and user glob exclusions."""

    DEFAULT_EXCLUDES = {
        ".git/**", ".venv/**", "venv/**", "node_modules/**", "__pycache__/**",
        ".pytest_cache/**", "dist/**", "build/**", ".next/**", "out/**",
        "coverage/**", "target/**", "vendor/**", "packages/**", "bin/**", "obj/**",
        ".vs/**", ".idea/**", ".vscode/**", ".agents/**", ".opencode/**",
        "**/*.min.js", "**/*.min.css", "**/*.map",
        "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
        "bun.lockb", "*.tsbuildinfo", "*.pyc", "*.pyo", "*.so", "*.dll",
        "*.dylib", "*.exe", "*.pdb", "*.nupkg", "*.xdt", "*.transform",
        "*.user", "*.suo", "*.cache", "*.png", "*.jpg", "*.jpeg", "*.gif",
        "*.webp", "*.ico", "*.svg", "*.woff", "*.woff2", "*.ttf", "*.otf",
        "*.eot", "*.mp3", "*.mp4", "*.webm", "*.zip", "*.tar", "*.gz",
        "*.rar", "*.7z", "*.pdf", "*.log", ".env", ".env.*", ".DS_Store",
        "Thumbs.db", ".llm_summary_cache.json", ".mapper_state.json",
    }

    def __init__(self, project_path: Path, excludes: Sequence[str]):
        self.project_path = project_path.resolve()
        self.excludes = set(self.DEFAULT_EXCLUDES) | set(excludes)

    def ignored(self, path: Path) -> bool:
        relative = path.relative_to(self.project_path).as_posix()
        return any(
            fnmatch.fnmatch(relative, pattern) or fnmatch.fnmatch(path.name, pattern)
            for pattern in self.excludes
        )

    def files(self) -> Iterable[Path]:
        for root, dirs, names in os.walk(self.project_path):
            root_path = Path(root)
            dirs[:] = [
                name
                for name in dirs
                if not name.startswith(".") and not self.ignored(root_path / name)
            ]
            for name in names:
                path = root_path / name
                if not self.ignored(path) and path.is_file():
                    try:
                        if path.stat().st_size <= 2_000_000:
                            yield path
                    except OSError:
                        continue


class DependencyGraph:
    """Resolve local JS/TS, Python, C#, and Razor/MVC dependencies."""

    JS_EXTENSIONS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")
    PY_EXTENSIONS = (".py",)

    def __init__(self, project_path: Path, files: Sequence[Dict[str, Any]]):
        self.project_path = project_path
        self.files = {item["path"] for item in files}
        self.files_lower = {p.lower(): p for p in self.files}
        self.aliases = self._load_aliases()
        self.class_to_files: Dict[str, List[str]] = {}
        self.partial_to_files: Dict[str, List[str]] = {}

        for item in files:
            path = item["path"]
            for cls in item.get("classes", []):
                name = cls.get("name") if isinstance(cls, dict) else cls
                if name:
                    self.class_to_files.setdefault(name, []).append(path)
            if path.endswith(".cshtml"):
                stem = Path(path).stem
                self.partial_to_files.setdefault(stem.lower(), []).append(path)

    def _load_aliases(self) -> Dict[str, List[str]]:
        aliases: Dict[str, List[str]] = {}
        for config_name in ("tsconfig.json", "jsconfig.json"):
            config_path = self.project_path / config_name
            if not config_path.exists():
                continue
            try:
                raw = re.sub(
                    r"/\*.*?\*/|//.*?$",
                    "",
                    config_path.read_text(encoding="utf-8"),
                    flags=re.MULTILINE | re.DOTALL,
                )
                config = json.loads(raw)
                options = config.get("compilerOptions", {})
                base = Path(options.get("baseUrl", "."))
                for key, targets in options.get("paths", {}).items():
                    aliases[key.rstrip("*")] = [str(base / target.rstrip("*")) for target in targets]
            except (OSError, json.JSONDecodeError, TypeError):
                continue
        return aliases

    def _candidates(self, source: str, importer: str) -> Iterable[str]:
        roots: List[str] = []
        if source.startswith("@/"):
            aliased = source[2:]
            roots.extend((aliased, str(Path("src") / aliased)))
        else:
            for alias, targets in self.aliases.items():
                if source.startswith(alias):
                    roots.extend(target + source[len(alias) :] for target in targets)
            if source.startswith("."):
                level = len(source) - len(source.lstrip("."))
                parent = Path(importer).parent
                for _ in range(max(level - 1, 0)):
                    parent = parent.parent
                roots.append(str(parent / source[level:]))
            elif not roots:
                return
        for root in roots:
            root = root.replace("\\", "/")
            for extension in self.JS_EXTENSIONS + self.PY_EXTENSIONS + ("",):
                candidate = Path(root).with_suffix(extension) if extension else Path(root)
                yield candidate.as_posix()
                yield (Path(root) / ("index" + extension)).as_posix()
                yield (Path(root) / ("__init__" + extension)).as_posix()

    def _resolve_web_or_mvc_ref(self, ref: str, importer: str) -> List[str]:
        resolved: List[str] = []
        cleaned = ref.split("?")[0].split("#")[0].strip()
        if not cleaned or cleaned.startswith(("http://", "https://", "//")):
            return resolved

        if cleaned.startswith("~/"):
            rel = cleaned[2:].lstrip("/")
            if rel in self.files:
                resolved.append(rel)
            elif rel.lower() in self.files_lower:
                resolved.append(self.files_lower[rel.lower()])
        elif cleaned.endswith((".js", ".css", ".cshtml")):
            rel = cleaned.lstrip("/")
            if rel in self.files:
                resolved.append(rel)
            elif rel.lower() in self.files_lower:
                resolved.append(self.files_lower[rel.lower()])
            else:
                same_dir = (Path(importer).parent / Path(rel).name).as_posix()
                if same_dir in self.files:
                    resolved.append(same_dir)

        # Razor partial name without extension (e.g. "_RegistrarHistorialClinicoMascota")
        stem = Path(cleaned).stem.lower()
        if importer.endswith(".cshtml") and stem in self.partial_to_files:
            for cand in self.partial_to_files[stem]:
                if cand != importer:
                    resolved.append(cand)

        # Controller name from Url.Action / BeginForm
        ctrl_candidate = f"Controllers/{cleaned}Controller.cs"
        if ctrl_candidate in self.files:
            resolved.append(ctrl_candidate)
        elif ctrl_candidate.lower() in self.files_lower:
            resolved.append(self.files_lower[ctrl_candidate.lower()])

        # C# class/model/service/DAO name (y resolución de interfaz IFoo -> Foo)
        if cleaned in self.class_to_files:
            for cand in self.class_to_files[cleaned]:
                if cand != importer:
                    resolved.append(cand)
        if len(cleaned) > 2 and cleaned.startswith("I") and cleaned[1].isupper():
            impl = cleaned[1:]
            if impl in self.class_to_files:
                for cand in self.class_to_files[impl]:
                    if cand != importer:
                        resolved.append(cand)

        return resolved

    def build(self, files: Sequence[Dict[str, Any]], refs_by_file: Dict[str, List[str]]) -> Dict[str, List[str]]:
        graph: Dict[str, List[str]] = {}
        for item in files:
            path = item["path"]
            deps: Set[str] = set()
            for source in item.get("imports", []):
                for candidate in self._candidates(source, path):
                    if candidate in self.files and candidate != path:
                        deps.add(candidate)
                        break

            for ref in refs_by_file.get(path, []):
                for target in self._resolve_web_or_mvc_ref(ref, path):
                    if target != path:
                        deps.add(target)

            # Link Views/<Controller>/<Action>.cshtml -> Controllers/<Controller>Controller.cs
            if path.startswith("Views/") and path.endswith(".cshtml"):
                parts = Path(path).parts
                if len(parts) >= 3 and parts[1].lower() != "shared":
                    ctrl = f"Controllers/{parts[1]}Controller.cs"
                    if ctrl in self.files:
                        deps.add(ctrl)
                    elif ctrl.lower() in self.files_lower:
                        deps.add(self.files_lower[ctrl.lower()])

            graph[path] = sorted(deps)
        return graph


def _atomic_write_json(path: Path, data: Dict[str, Any]) -> str:
    """Serialize JSON and write atomically via a temp file; return serialized string."""
    serialized = json.dumps(data, indent=2, ensure_ascii=False)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        tmp_path.write_text(serialized + "\n", encoding="utf-8")
        os.replace(tmp_path, path)
    except OSError:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise
    return serialized


def _load_json_dict(path: Optional[Path]) -> Optional[Dict[str, Any]]:
    if path is None or not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def _merge_synonyms_dicts(*sources: Dict[str, Any]) -> Dict[str, List[str]]:
    merged: Dict[str, List[str]] = {}
    for src in sources:
        if not isinstance(src, dict):
            continue
        for key, vals in src.items():
            k = str(key).strip().lower()
            if not k or not isinstance(vals, list):
                continue
            cur = merged.setdefault(k, [])
            seen = set(cur)
            for v in vals:
                item = str(v).strip().lower()
                if item and item not in seen:
                    seen.add(item)
                    cur.append(item)
    return {k: v for k, v in merged.items() if v}


def _load_rag_override_synonyms(project_path: Path) -> Dict[str, List[str]]:
    overrides = _load_json_dict(project_path / ".agents" / "rules" / "rag-overrides.json")
    if not overrides:
        return {}
    raw_syns = overrides.get("synonyms", {})
    return _merge_synonyms_dicts(raw_syns) if isinstance(raw_syns, dict) else {}


def _load_feedback_failure_hints(project_path: Path) -> Dict[str, List[str]]:
    """Lee queries.jsonl + feedback.jsonl para extraer consultas fallidas (misses) por archivo."""
    fb_dir = project_path / ".agents" / "rag-feedback"
    queries_path = fb_dir / "queries.jsonl"
    feedback_path = fb_dir / "feedback.jsonl"
    if not feedback_path.is_file():
        return {}

    query_text_by_id: Dict[str, str] = {}
    if queries_path.is_file():
        try:
            for line in queries_path.read_text(encoding="utf-8", errors="replace").splitlines():
                line = line.strip()
                if not line:
                    continue
                rec = json.loads(line)
                qid = str(rec.get("query_id", "")).strip()
                qtxt = str(rec.get("query", "")).strip()
                if qid and qtxt:
                    query_text_by_id[qid] = qtxt
        except (OSError, json.JSONDecodeError):
            pass

    hints: Dict[str, List[str]] = {}
    try:
        for line in feedback_path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            qid = str(rec.get("query_id", "")).strip()
            qtxt = query_text_by_id.get(qid, "")
            reason = str(rec.get("reason", "")).strip()
            note = f"{qtxt} ({reason})" if (qtxt and reason) else (qtxt or reason)
            if not note:
                continue
            for missed in rec.get("missed") or []:
                norm = str(missed).strip().replace("\\", "/").lstrip("./")
                if not norm:
                    continue
                bucket = hints.setdefault(norm, [])
                if note not in bucket:
                    bucket.append(note)
    except (OSError, json.JSONDecodeError):
        pass
    return hints


def _normalize_target_paths(raw_paths: Optional[Sequence[str]]) -> Optional[Set[str]]:
    if not raw_paths:
        return None
    out: Set[str] = set()
    for entry in raw_paths:
        for part in str(entry).split(","):
            norm = part.strip().replace("\\", "/").lstrip("./")
            if norm:
                out.add(norm)
    return out or None


class ProjectMapper:
    """Coordinate walking, modular language extraction, graph building, and output."""

    ENTRY_FILENAMES = {
        "main.py", "app.py", "wsgi.py", "asgi.py", "manage.py", "cli.py",
        "index.js", "index.ts", "server.js", "server.ts", "app.js", "app.ts",
        "program.cs", "startup.cs", "global.asax.cs", "global.asax",
    }

    def __init__(
        self,
        project_path: Path,
        include_lines: bool = False,
        light: bool = False,
        excludes: Sequence[str] = (),
        profile_path: Optional[Path] = None,
        llm_summaries: bool = False,
        llm_model: str = DEFAULT_LLM_MODEL,
        llm_min_lines: int = 20,
        llm_all: bool = False,
        llm_workers: int = 4,
        llm_cache_path: Optional[Path] = None,
        llm_api_key: Optional[str] = None,
        state_path: Optional[Path] = None,
        full: bool = False,
        refresh_llm: bool = False,
        target_paths: Optional[Sequence[str]] = None,
        only_missing_llm: bool = False,
        failure_hints: Optional[Dict[str, List[str]]] = None,
    ):
        self.project_path = project_path.resolve()
        self.include_lines = include_lines
        self.light = light
        self.excludes = tuple(sorted(set(excludes)))
        self.walker = FileWalker(self.project_path, excludes)
        self.profile = MapperProfile.load(self.project_path, profile_path)
        self.override_synonyms = _load_rag_override_synonyms(self.project_path)
        self.llm_summaries = llm_summaries or only_missing_llm or refresh_llm
        self.llm_model = llm_model
        self.llm_min_lines = llm_min_lines
        self.llm_all = llm_all
        self.llm_workers = llm_workers
        self.llm_cache_path = llm_cache_path or (self.project_path / ".agents" / "rules" / ".llm_summary_cache.json")
        self.llm_api_key = llm_api_key
        self.state_path = state_path
        self.full = full
        self.refresh_llm = refresh_llm
        self.target_paths = _normalize_target_paths(target_paths)
        self.only_missing_llm = only_missing_llm
        self.failure_hints: Dict[str, List[str]] = dict(failure_hints or {})
        self.entry_points: List[str] = []
        self.last_stats: Dict[str, Any] = {}

    def _config_signature(self) -> str:
        profile_hash = "none"
        if self.profile.loaded:
            profile_hash = hashlib.sha256(
                json.dumps(self.profile.raw, sort_keys=True, ensure_ascii=False).encode("utf-8")
            ).hexdigest()[:16]
        payload = {
            "mapper_version": MAPPER_VERSION,
            "include_lines": self.include_lines,
            "light": self.light,
            "excludes": list(self.excludes),
            "profile_hash": profile_hash,
        }
        return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()[:16]

    def _check_entry_point(self, path: Path, rel_path: str) -> None:
        if path.name.lower() in self.ENTRY_FILENAMES or self.profile.is_entry_point(rel_path):
            self.entry_points.append(rel_path)

    def _architecture(self, files: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
        directories = sorted(
            {Path(item["path"]).parts[0] for item in files if len(Path(item["path"]).parts) > 1}
        )
        groups = {
            "core_modules": [],
            "utils": [],
            "tests": [],
            "config": [],
            "infrastructure": [],
        }
        for directory in directories:
            name = directory.lower()
            if any(
                token in name
                for token in (
                    "src", "app", "lib", "core", "module", "component", "package",
                    "controller", "service", "dao", "model", "viewmodel", "view", "filter",
                )
            ):
                groups["core_modules"].append(directory)
            elif any(token in name for token in ("test", "spec", "e2e")):
                groups["tests"].append(directory)
            elif any(token in name for token in ("util", "helper", "tool", "script", "shared", "common", "content")):
                groups["utils"].append(directory)
            elif any(token in name for token in ("config", "setting", "env", "docker", "k8s", "app_start")):
                groups["config"].append(directory)
            elif any(token in name for token in ("infra", "deploy", "terraform", "ansible")):
                groups["infrastructure"].append(directory)
        return {
            "entry_points": sorted(self.entry_points) or ["(detectar manualmente)"],
            **groups,
            "all_directories": directories,
        }

    def _extract_item(self, path: Path, rel_path: str, content: str) -> Tuple[Dict[str, Any], List[str]]:
        language = LANGUAGE_MAP.get(path.suffix.lower(), "unknown")
        extracted = extract_file_info(content, path, language, self.include_lines)
        role = (
            self.profile.infer_role(rel_path, language, content, extracted)
            or infer_role(rel_path, language, extracted)
        )
        contracts = self.profile.extract_contracts(rel_path, language, content)
        summary, context, keywords = build_summary_and_context(
            rel_path, language, extracted, role, contracts=contracts or None
        )

        classes = extracted.get("classes", [])
        functions = extracted.get("functions", [])
        line_count = len(content.splitlines())
        complexity = "low" if line_count < 30 else "medium" if line_count < 100 else "high"
        content_hash = hashlib.sha256(content.encode("utf-8", errors="ignore")).hexdigest()[:16]
        references = extracted.get("references", [])

        item: Dict[str, Any] = {
            "path": rel_path,
            "language": language,
            "role": role,
            "size_lines": line_count,
            "content_hash": content_hash,
            "summary": summary,
            "context": context,
            "keywords": keywords,
            "imports": sorted(set(extracted.get("imports", []))),
            "exports": sorted(set(extracted.get("exports", []))),
            "classes": classes,
            "functions": functions,
            "complexity": complexity,
        }
        if contracts:
            item["contracts"] = contracts
        if self.light:
            item = {
                key: item[key]
                for key in ("path", "summary", "imports", "exports", "complexity")
            }
        return item, references

    @staticmethod
    def _llm_snapshot(item: Dict[str, Any]) -> Tuple[Any, Any, Tuple[Any, ...], Any]:
        return (
            item.get("summary"),
            item.get("context"),
            tuple(item.get("keywords", [])),
            item.get("llm_summary"),
        )

    def _enrich_missing_only(self, existing_map: Dict[str, Any]) -> Tuple[Dict[str, Any], bool]:
        """Enrich only missing or targeted LLM summaries on an existing project_map.json."""
        updated = copy.deepcopy(existing_map)
        files: List[Dict[str, Any]] = [
            item for item in updated.get("files", [])
            if isinstance(item, dict) and item.get("path")
        ]
        if any("content_hash" not in item or "language" not in item for item in files):
            raise ValueError("El mapa existente fue generado con --light y no es compatible con --only-missing-llm.")

        items_with_content: List[Tuple[Dict[str, Any], Union[str, Callable[[], str]]]] = []
        before: Dict[str, Tuple[Any, Any, Tuple[Any, ...], Any]] = {}
        active_paths = {item["path"] for item in files}

        for item in files:
            rel_path = item["path"]
            before[rel_path] = self._llm_snapshot(item)
            disk_path = self.project_path / rel_path
            if not disk_path.is_file():
                continue

            if not qualifies_for_llm(item, min_lines=self.llm_min_lines, summarize_all=self.llm_all):
                items_with_content.append((item, ""))
                continue

            if not self.refresh_llm and has_valid_llm_summary(item, self.llm_model):
                items_with_content.append((item, ""))
                continue

            def _make_loader(p: Path = disk_path, target_item: Dict[str, Any] = item) -> str:
                try:
                    text = p.read_text(encoding="utf-8-sig", errors="ignore")
                except OSError:
                    return ""
                disk_hash = hashlib.sha256(text.encode("utf-8", errors="ignore")).hexdigest()[:16]
                target_item["content_hash"] = disk_hash
                target_item["size_lines"] = len(text.splitlines())
                return text

            items_with_content.append((item, _make_loader))

        stack_hint = self.profile.raw.get("stack", []) if self.profile.loaded else []
        llm_stats = enrich_files_with_llm(
            items_with_content=items_with_content,
            cache_path=self.llm_cache_path,
            project_path=self.project_path,
            model=self.llm_model,
            min_lines=self.llm_min_lines,
            summarize_all=self.llm_all,
            max_workers=self.llm_workers,
            api_key=self.llm_api_key,
            stack_hint=stack_hint,
            refresh=self.refresh_llm,
            target_paths=self.target_paths,
            active_paths=active_paths,
            seed_items=files,
            failure_hints=self.failure_hints,
        )
        llm_applied = sum(1 for item in files if self._llm_snapshot(item) != before.get(item["path"]))
        if llm_applied == 0:
            self.last_stats = {
                "mode": "only_missing_llm",
                "unchanged": len(files),
                "modified": 0,
                "added": 0,
                "deleted": 0,
                "llm_applied": 0,
                "llm_stats": llm_stats,
                "wrote_map": False,
            }
            return existing_map, False

        updated["generated_at"] = datetime.now(timezone.utc).isoformat()
        metadata = updated.setdefault("metadata", {})
        metadata["llm_enrichment"] = {"model": self.llm_model, **llm_stats}
        self.last_stats = {
            "mode": "only_missing_llm",
            "unchanged": len(files),
            "modified": 0,
            "added": 0,
            "deleted": 0,
            "llm_applied": llm_applied,
            "llm_stats": llm_stats,
            "wrote_map": True,
        }
        return updated, True

    def generate_or_update(
        self,
        existing_map: Optional[Dict[str, Any]] = None,
    ) -> Tuple[Dict[str, Any], bool]:
        """Generate a map or incrementally update an existing one; return (map_data, changed)."""
        if self.only_missing_llm and existing_map is not None and not self.full:
            return self._enrich_missing_only(existing_map)

        self.entry_points = []
        config_sig = self._config_signature()
        state = (_load_json_dict(self.state_path) or {}) if not self.full else {}
        state_files: Dict[str, Any] = state.get("files", {}) if state.get("version") == STATE_VERSION and isinstance(state.get("files"), dict) else {}

        existing_by_path: Dict[str, Dict[str, Any]] = {}
        if existing_map and not self.full:
            raw_files = existing_map.get("files", [])
            if isinstance(raw_files, list):
                existing_by_path = {
                    item["path"]: item
                    for item in raw_files
                    if isinstance(item, dict) and item.get("path")
                }

        existing_compatible = bool(existing_by_path) and (
            self.light or all("content_hash" in it for it in existing_by_path.values())
        )
        config_matches = (
            not self.full
            and existing_compatible
            and state.get("config_sig") == config_sig
        )

        files: List[Dict[str, Any]] = []
        items_with_content: List[Tuple[Dict[str, Any], Union[str, Callable[[], str]]]] = []
        refs_by_file: Dict[str, List[str]] = {}
        new_state_files: Dict[str, Dict[str, Any]] = {}
        unchanged_count = 0
        modified_count = 0
        added_count = 0
        state_dirty = (not state) or (state.get("config_sig") != config_sig)

        for path in self.walker.files():
            rel_path = path.relative_to(self.project_path).as_posix()
            self._check_entry_point(path, rel_path)
            try:
                stat = path.stat()
            except OSError:
                continue

            mtime_ns = getattr(stat, "st_mtime_ns", int(stat.st_mtime * 1_000_000_000))
            size = stat.st_size
            prev_item = existing_by_path.get(rel_path) if existing_compatible else None
            prev_state = state_files.get(rel_path) if isinstance(state_files.get(rel_path), dict) else None
            can_reuse_structural = config_matches and prev_item is not None and prev_state is not None

            if (
                can_reuse_structural
                and prev_state.get("mtime_ns") == mtime_ns
                and prev_state.get("size") == size
            ):
                item = copy.deepcopy(prev_item)
                refs_by_file[rel_path] = list(prev_state.get("references", []))
                new_state_files[rel_path] = prev_state
                unchanged_count += 1
                if not self.light:
                    def _lazy_read(p: Path = path) -> str:
                        try:
                            return p.read_text(encoding="utf-8-sig", errors="ignore")
                        except OSError:
                            return ""
                    items_with_content.append((item, _lazy_read))
                files.append(item)
                continue

            try:
                content = path.read_text(encoding="utf-8-sig", errors="ignore")
            except OSError:
                continue
            content_hash = hashlib.sha256(content.encode("utf-8", errors="ignore")).hexdigest()[:16]

            if (
                can_reuse_structural
                and prev_state.get("content_hash") == content_hash
                and (self.light or prev_item.get("content_hash") == content_hash)
            ):
                item = copy.deepcopy(prev_item)
                refs_by_file[rel_path] = list(prev_state.get("references", []))
                new_state_files[rel_path] = {
                    **prev_state,
                    "mtime_ns": mtime_ns,
                    "size": size,
                }
                state_dirty = True
                unchanged_count += 1
                if not self.light:
                    items_with_content.append((item, content))
                files.append(item)
                continue

            if rel_path in existing_by_path:
                modified_count += 1
            else:
                added_count += 1

            item, references = self._extract_item(path, rel_path, content)
            refs_by_file[rel_path] = references
            new_state_files[rel_path] = {
                "mtime_ns": mtime_ns,
                "size": size,
                "content_hash": content_hash,
                "references": references,
            }
            state_dirty = True
            if not self.light:
                items_with_content.append((item, content))
            files.append(item)

        active_paths = {item["path"] for item in files}
        deleted_count = len(set(existing_by_path.keys()) - active_paths) if existing_by_path else 0
        if deleted_count > 0:
            state_dirty = True

        before_llm = {item["path"]: self._llm_snapshot(item) for item in files}
        llm_stats: Optional[Dict[str, int]] = None
        seed_items = [
            item for item in (existing_map.get("files", []) if existing_map else [])
            if isinstance(item, dict) and item.get("path")
        ]
        if self.llm_summaries and not self.light and items_with_content:
            stack_hint = self.profile.raw.get("stack", []) if self.profile.loaded else []
            llm_stats = enrich_files_with_llm(
                items_with_content=items_with_content,
                cache_path=self.llm_cache_path,
                project_path=self.project_path,
                model=self.llm_model,
                min_lines=self.llm_min_lines,
                summarize_all=self.llm_all,
                max_workers=self.llm_workers,
                api_key=self.llm_api_key,
                stack_hint=stack_hint,
                refresh=self.refresh_llm,
                target_paths=self.target_paths,
                active_paths=active_paths,
                seed_items=seed_items,
                failure_hints=self.failure_hints,
            )
        llm_applied = sum(1 for item in files if self._llm_snapshot(item) != before_llm.get(item["path"]))

        if self.state_path is not None and state_dirty:
            try:
                _atomic_write_json(
                    self.state_path,
                    {
                        "version": STATE_VERSION,
                        "config_sig": config_sig,
                        "files": new_state_files,
                    },
                )
            except OSError as exc:
                print(f"[project-mapper] Aviso: no se pudo guardar estado incremental: {exc}", file=sys.stderr)

        existing_syns = (
            existing_map.get("metadata", {}).get("synonyms", {})
            if isinstance(existing_map, dict) and isinstance(existing_map.get("metadata"), dict)
            else {}
        )
        merged_synonyms = _merge_synonyms_dicts(
            existing_syns if not self.full else {},
            self.profile.synonyms,
            self.override_synonyms,
        )
        synonyms_changed = bool(merged_synonyms != (existing_syns if isinstance(existing_syns, dict) else {}))

        structural_changes = added_count + modified_count + deleted_count
        if (
            existing_map is not None
            and not self.full
            and config_matches
            and structural_changes == 0
            and llm_applied == 0
            and not synonyms_changed
        ):
            self.last_stats = {
                "mode": "incremental",
                "unchanged": unchanged_count,
                "modified": 0,
                "added": 0,
                "deleted": 0,
                "llm_applied": 0,
                "llm_stats": llm_stats,
                "wrote_map": False,
            }
            return existing_map, False

        files.sort(key=lambda item: item["path"])
        total_symbols = sum(
            len(item.get("classes", [])) + len(item.get("functions", []))
            for item in files
        )
        graph = DependencyGraph(self.project_path, files).build(files, refs_by_file)

        metadata: Dict[str, Any] = {
            "mapper_version": MAPPER_VERSION,
            "languages_found": sorted(set(item.get("language", "unknown") for item in files)),
        }
        if self.profile.loaded and self.profile.source_path:
            try:
                metadata["profile_used"] = self.profile.source_path.relative_to(self.project_path).as_posix()
            except ValueError:
                metadata["profile_used"] = str(self.profile.source_path)
        if merged_synonyms:
            metadata["synonyms"] = merged_synonyms
        if llm_stats is not None:
            metadata["llm_enrichment"] = {"model": self.llm_model, **llm_stats}

        result = {
            "project_name": self.project_path.name,
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "total_files": len(files),
            "total_symbols": total_symbols,
            "architecture": self._architecture(files),
            "files": files,
            "dependency_graph": graph,
            "metadata": metadata,
        }
        self.last_stats = {
            "mode": "full" if (self.full or existing_map is None) else "incremental",
            "unchanged": unchanged_count,
            "modified": modified_count,
            "added": added_count,
            "deleted": deleted_count,
            "llm_applied": llm_applied,
            "llm_stats": llm_stats,
            "wrote_map": True,
        }
        return result, True

    def generate_map(self, existing_map: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        project_map, _ = self.generate_or_update(existing_map=existing_map)
        return project_map


def main() -> None:
    parser = argparse.ArgumentParser(description="Project Mapper para Antigravity")
    parser.add_argument("--project", "-p", default=".", help="Ruta al proyecto")
    parser.add_argument("--output", "-o", default=None, help="Ruta de salida del JSON")
    parser.add_argument("--force", "-f", action="store_true", help="Ignora --max-age-hours (mantiene actualización incremental)")
    parser.add_argument("--full", action="store_true", help="Reconstruye el mapa estructural completo (conserva caché LLM)")
    parser.add_argument("--max-age-hours", type=float, default=0.0, help="Omite si el mapa es más reciente que N horas (def: 0, siempre incremental)")
    parser.add_argument("--light", action="store_true", help="Solo path, summary, imports, exports y complexity")
    parser.add_argument("--include-lines", action="store_true", help="Incluir líneas en clases y funciones")
    parser.add_argument("--exclude", action="append", default=[], help="Patrón glob adicional a ignorar; se puede repetir")
    parser.add_argument("--profile", default=None, help="Ruta a mapper-profile.json (def: .agents/rules/mapper-profile.json)")
    parser.add_argument("--detect-stack", action="store_true", help="Detecta stack/manifiestos y estado del perfil en JSON y termina")
    parser.add_argument("--llm-summaries", action="store_true", help="Enriquece resúmenes/contexto con LLM vía OpenRouter (solo archivos nuevos/cambiados/faltantes)")
    parser.add_argument("--only-missing-llm", action="store_true", help="Solo completa resúmenes LLM faltantes sobre el mapa existente")
    parser.add_argument("--refresh-llm", action="store_true", help="Regenera resúmenes LLM ignorando caché (combinable con --paths)")
    parser.add_argument("--paths", action="append", default=[], help="Limita --llm-summaries/--refresh-llm a rutas específicas (repetible o separado por comas)")
    parser.add_argument("--refresh-files", action="append", default=[], help="Atajo para --refresh-llm --paths <r1,r2> (invalida caché solo para esos archivos)")
    parser.add_argument("--failure-context", default="", help="Contexto de búsquedas fallidas para guiar el prompt LLM de --refresh-files/--paths")
    parser.add_argument("--from-feedback", action="store_true", help="Lee misses desde .agents/rag-feedback/ para guiar --refresh-files / --llm-summaries")
    parser.add_argument("--llm-model", default=DEFAULT_LLM_MODEL, help=f"Modelo OpenRouter para resúmenes (def: {DEFAULT_LLM_MODEL})")
    parser.add_argument("--llm-min-lines", type=int, default=20, help="Mínimo de líneas para resumir con LLM (def: 20)")
    parser.add_argument("--llm-all", action="store_true", help="Resume también archivos chicos o de configuración con LLM")
    parser.add_argument("--llm-workers", type=int, default=4, help="Concurrencia máxima para llamadas LLM (def: 4)")
    parser.add_argument("--api-key", default=None, help="API key de OpenRouter (opcional; usa OPENROUTER_API_KEY o .env)")
    args = parser.parse_args()
    project_path = Path(args.project).resolve()

    if args.detect_stack:
        print(json.dumps(detect_stack(project_path), indent=2, ensure_ascii=False))
        return

    if not args.output:
        parser.error("Se requiere --output/-o (salvo con --detect-stack).")
    output_path = Path(args.output).resolve()

    existing_map = _load_json_dict(output_path)
    if (
        args.max_age_hours > 0
        and not args.force
        and not args.full
        and not args.refresh_llm
        and not args.only_missing_llm
        and existing_map is not None
    ):
        try:
            generated = datetime.fromisoformat(str(existing_map["generated_at"]).replace("Z", "+00:00"))
            if (datetime.now(timezone.utc) - generated).total_seconds() / 3600 < args.max_age_hours:
                print(f"Mapa reciente ({output_path}); use --force para actualizar.")
                return
        except (KeyError, TypeError, ValueError):
            pass

    if args.only_missing_llm and existing_map is None:
        print(
            f"[project-mapper] No existe mapa previo en {output_path}; se genera mapa inicial completo.",
            file=sys.stderr,
        )

    profile_path = Path(args.profile) if args.profile else None
    llm_cache_path = output_path.parent / ".llm_summary_cache.json"
    state_path = output_path.parent / ".mapper_state.json"

    auto_excludes = list(args.exclude)
    for internal_path in (output_path, llm_cache_path, state_path):
        try:
            rel_internal = internal_path.resolve().relative_to(project_path).as_posix()
            auto_excludes.append(rel_internal)
        except ValueError:
            pass

    refresh_llm = bool(args.refresh_llm or args.refresh_files)
    combined_paths = list(args.paths) + list(args.refresh_files)
    failure_hints: Dict[str, List[str]] = {}
    if args.from_feedback:
        failure_hints = _load_feedback_failure_hints(project_path)
    if args.failure_context and args.failure_context.strip():
        note = args.failure_context.strip()
        target_set = _normalize_target_paths(combined_paths) or set(failure_hints.keys())
        for tp in target_set:
            bucket = failure_hints.setdefault(tp, [])
            if note not in bucket:
                bucket.append(note)

    mapper = ProjectMapper(
        project_path=project_path,
        include_lines=args.include_lines,
        light=args.light,
        excludes=auto_excludes,
        profile_path=profile_path,
        llm_summaries=args.llm_summaries,
        llm_model=args.llm_model,
        llm_min_lines=args.llm_min_lines,
        llm_all=args.llm_all,
        llm_workers=args.llm_workers,
        llm_cache_path=llm_cache_path,
        llm_api_key=args.api_key,
        state_path=state_path,
        full=args.full,
        refresh_llm=refresh_llm,
        target_paths=combined_paths,
        only_missing_llm=args.only_missing_llm,
        failure_hints=failure_hints,
    )
    project_map, changed = mapper.generate_or_update(existing_map=existing_map)
    stats = mapper.last_stats

    print(
        f"Delta estructural ({stats.get('mode', 'incremental')}): "
        f"{stats.get('unchanged', 0)} sin cambios | "
        f"{stats.get('modified', 0)} modificados | "
        f"{stats.get('added', 0)} nuevos | "
        f"{stats.get('deleted', 0)} eliminados"
    )
    llm_stats = stats.get("llm_stats")
    if llm_stats is not None:
        print(
            f"LLM ({args.llm_model}): "
            f"{llm_stats.get('generated', 0)} generados | "
            f"{llm_stats.get('cached', 0)} reutilizados | "
            f"{llm_stats.get('skipped', 0)} omitidos | "
            f"{llm_stats.get('failed', 0)} fallidos"
        )

    if not changed:
        print(f"Mapa al día (sin cambios; no se reescribió {output_path}).")
        return

    serialized = _atomic_write_json(output_path, project_map)
    size_kb = len((serialized + "\n").encode("utf-8")) / 1024
    estimated_tokens = len(serialized) // 4
    print(f"Mapa generado: {output_path}")
    print(f"Archivos procesados: {project_map['total_files']}")
    print(f"Símbolos reales detectados: {project_map['total_symbols']}")
    print(f"Tamaño JSON: {size_kb:.1f} KB")
    print(f"Tokens estimados: ~{estimated_tokens}")


if __name__ == "__main__":
    main()
