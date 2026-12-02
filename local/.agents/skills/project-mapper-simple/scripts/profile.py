"""Declarative project profile loader and stack detector for project-mapper-simple.

Pure Python stdlib. Loads optional `.agents/rules/mapper-profile.json` generated
by an agent (e.g. grounded via MCP context7) to enrich architectural roles,
entry points, contracts (endpoints, data access, config keys, DI bindings),
and domain synonyms without hardcoding framework rules into core extractors.
"""

from __future__ import annotations

import fnmatch
import hashlib
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Dict, List, Optional, Pattern, Tuple

DEFAULT_PROFILE_REL = Path(".agents") / "rules" / "mapper-profile.json"
CONTRACT_CATEGORIES = ("endpoints", "data_access", "config_keys", "di_bindings")

KNOWN_FRAMEWORKS = {
    "next": "Next.js",
    "react": "React",
    "vue": "Vue",
    "nuxt": "Nuxt",
    "svelte": "Svelte",
    "@sveltejs/kit": "SvelteKit",
    "@angular/core": "Angular",
    "@nestjs/core": "NestJS",
    "express": "Express",
    "fastify": "Fastify",
    "hono": "Hono",
    "prisma": "Prisma",
    "@prisma/client": "Prisma",
    "drizzle-orm": "Drizzle",
    "typeorm": "TypeORM",
    "mongoose": "Mongoose",
    "zod": "Zod",
    "tailwindcss": "Tailwind CSS",
    "fastapi": "FastAPI",
    "django": "Django",
    "flask": "Flask",
    "sqlalchemy": "SQLAlchemy",
    "pydantic": "Pydantic",
    "celery": "Celery",
    "pytest": "Pytest",
    "dapper": "Dapper",
    "entityframework": "Entity Framework",
    "microsoft.entityframeworkcore": "Entity Framework Core",
    "microsoft.aspnetcore": "ASP.NET Core",
    "microsoft.aspnet.mvc": "ASP.NET MVC",
    "mediatr": "MediatR",
    "fluentvalidation": "FluentValidation",
    "serilog": "Serilog",
    "automapper": "AutoMapper",
}


def _safe_compile(pattern: str, flags: int = 0) -> Optional[Pattern[str]]:
    """Compile a regex safely, returning None with a stderr warning if invalid."""
    if not pattern or not isinstance(pattern, str):
        return None
    try:
        return re.compile(pattern, flags)
    except re.error as exc:
        print(f"[mapper-profile] Regex inválida ignorada ({pattern!r}): {exc}", file=sys.stderr)
        return None


def _dedupe(items: List[str], limit: int = 25) -> List[str]:
    seen = set()
    out: List[str] = []
    for item in items:
        val = " ".join(str(item).split()).strip()
        if val and val not in seen:
            seen.add(val)
            out.append(val)
            if len(out) >= limit:
                break
    return out


def detect_stack(project_path: Path) -> Dict[str, Any]:
    """Detect project manifests, packages, frameworks, and profile freshness."""
    root = project_path.resolve()
    manifests: List[str] = []
    packages: List[str] = []
    signature_parts: List[str] = []

    def _record_manifest(path: Path, raw: str) -> None:
        rel = path.relative_to(root).as_posix()
        manifests.append(rel)
        digest = hashlib.sha256(raw.encode("utf-8", errors="ignore")).hexdigest()[:16]
        signature_parts.append(f"{rel}:{digest}")

    # 1. package.json
    pkg_json = root / "package.json"
    if pkg_json.is_file():
        try:
            raw = pkg_json.read_text(encoding="utf-8", errors="ignore")
            _record_manifest(pkg_json, raw)
            parsed = json.loads(raw)
            for section in ("dependencies", "devDependencies"):
                deps = parsed.get(section)
                if isinstance(deps, dict):
                    packages.extend(str(k) for k in deps.keys())
        except (OSError, json.JSONDecodeError, TypeError):
            pass

    # 2. pyproject.toml
    pyproject = root / "pyproject.toml"
    if pyproject.is_file():
        try:
            raw = pyproject.read_text(encoding="utf-8", errors="ignore")
            _record_manifest(pyproject, raw)
            for match in re.findall(r"""["']([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?(?:[<>!=~]=?[^"']*)?["']""", raw):
                if len(match) > 1:
                    packages.append(match)
        except OSError:
            pass

    # 3. requirements.txt
    req_txt = root / "requirements.txt"
    if req_txt.is_file():
        try:
            raw = req_txt.read_text(encoding="utf-8", errors="ignore")
            _record_manifest(req_txt, raw)
            for line in raw.splitlines():
                cleaned = line.split("#", 1)[0].strip()
                if not cleaned or cleaned.startswith("-"):
                    continue
                pkg = re.split(r"[<>=!~;\[\s]", cleaned, maxsplit=1)[0].strip()
                if pkg:
                    packages.append(pkg)
        except OSError:
            pass

    # 4. .csproj files (root + 2 levels deep, skipping bin/obj/packages/node_modules)
    skip_dirs = {".git", "node_modules", "bin", "obj", "packages", ".venv", "venv"}
    csproj_files: List[Path] = []
    for p in root.rglob("*.csproj"):
        rel_parts = p.relative_to(root).parts
        if len(rel_parts) <= 3 and not any(part.lower() in skip_dirs for part in rel_parts[:-1]):
            csproj_files.append(p)
    for csproj in sorted(csproj_files)[:10]:
        try:
            raw = csproj.read_text(encoding="utf-8-sig", errors="ignore")
            _record_manifest(csproj, raw)
            xml_root = ET.fromstring(raw)
            sdk = xml_root.attrib.get("Sdk", "")
            if sdk:
                packages.append(sdk)
            for elem in xml_root.iter():
                tag = elem.tag.split("}")[-1]
                if tag in ("PackageReference", "Reference") and "Include" in elem.attrib:
                    inc = elem.attrib["Include"].split(",", 1)[0].strip()
                    if inc:
                        packages.append(inc)
        except (OSError, ET.ParseError):
            pass

    # 5. go.mod / Cargo.toml / composer.json
    for fname in ("go.mod", "Cargo.toml", "composer.json"):
        fpath = root / fname
        if fpath.is_file():
            try:
                raw = fpath.read_text(encoding="utf-8", errors="ignore")
                _record_manifest(fpath, raw)
                if fname == "composer.json":
                    parsed = json.loads(raw)
                    for sec in ("require", "require-dev"):
                        if isinstance(parsed.get(sec), dict):
                            packages.extend(parsed[sec].keys())
            except (OSError, json.JSONDecodeError):
                pass

    unique_packages = _dedupe(packages, limit=120)
    frameworks: List[str] = []
    for pkg in unique_packages:
        low = pkg.lower()
        for key, label in KNOWN_FRAMEWORKS.items():
            if low == key or low.startswith(key + ".") or low.startswith(key + "-"):
                frameworks.append(label)
    frameworks = _dedupe(frameworks, limit=25)

    sig_payload = "|".join(sorted(signature_parts)) or root.name
    stack_signature = "sha256:" + hashlib.sha256(sig_payload.encode("utf-8")).hexdigest()[:24]

    profile_file = root / DEFAULT_PROFILE_REL
    profile_status = "missing"
    if profile_file.is_file():
        try:
            pdata = json.loads(profile_file.read_text(encoding="utf-8"))
            existing_sig = pdata.get("stack_signature", "")
            profile_status = "up_to_date" if existing_sig == stack_signature else "stale"
        except (OSError, json.JSONDecodeError):
            profile_status = "invalid"

    return {
        "project": root.name,
        "manifests": sorted(manifests),
        "frameworks_detected": frameworks,
        "packages_sample": unique_packages[:40],
        "stack_signature": stack_signature,
        "profile_path": DEFAULT_PROFILE_REL.as_posix(),
        "profile_status": profile_status,
    }


class MapperProfile:
    """Declarative rules loaded from `.agents/rules/mapper-profile.json`."""

    def __init__(self, data: Optional[Dict[str, Any]] = None, source_path: Optional[Path] = None):
        self.raw: Dict[str, Any] = data or {}
        self.source_path: Optional[Path] = source_path
        self.loaded: bool = bool(data)
        self.entry_points: List[str] = [
            str(p).replace("\\", "/").strip()
            for p in self.raw.get("entry_points", [])
            if isinstance(p, str) and p.strip()
        ]
        self.roles: List[Dict[str, Any]] = self._compile_roles(self.raw.get("roles", []))
        self.contracts: Dict[str, List[Dict[str, Any]]] = self._compile_contracts(
            self.raw.get("contracts", {})
        )
        self.synonyms: Dict[str, List[str]] = self._normalize_synonyms(self.raw.get("synonyms", {}))

    @classmethod
    def load(cls, project_path: Path, profile_path: Optional[Path] = None) -> "MapperProfile":
        target = profile_path.resolve() if profile_path else (project_path.resolve() / DEFAULT_PROFILE_REL)
        if not target.is_file():
            if profile_path is not None:
                print(f"[mapper-profile] Aviso: perfil no encontrado en {target}", file=sys.stderr)
            return cls()
        try:
            data = json.loads(target.read_text(encoding="utf-8-sig"))
            if not isinstance(data, dict):
                print(f"[mapper-profile] Aviso: {target} debe ser un objeto JSON.", file=sys.stderr)
                return cls()
            return cls(data=data, source_path=target)
        except (OSError, json.JSONDecodeError) as exc:
            print(f"[mapper-profile] Aviso: no se pudo leer {target}: {exc}", file=sys.stderr)
            return cls()

    @staticmethod
    def _compile_roles(raw_roles: Any) -> List[Dict[str, Any]]:
        compiled: List[Dict[str, Any]] = []
        if not isinstance(raw_roles, list):
            return compiled
        for idx, rule in enumerate(raw_roles):
            if not isinstance(rule, dict) or not rule.get("label"):
                continue
            patterns = []
            for pat in rule.get("content_patterns", []) or []:
                rx = _safe_compile(pat, re.MULTILINE)
                if rx is not None:
                    patterns.append(rx)
            compiled.append(
                {
                    "label": str(rule["label"]).strip(),
                    "priority": int(rule.get("priority", 0)),
                    "order": idx,
                    "match_mode": str(rule.get("match_mode", "any")).lower(),
                    "languages": {str(l).lower() for l in (rule.get("languages") or []) if l},
                    "path_globs": [str(g).replace("\\", "/") for g in (rule.get("path_globs") or []) if g],
                    "filename_suffixes": [str(s).lower() for s in (rule.get("filename_suffixes") or []) if s],
                    "base_classes": [str(b).lower() for b in (rule.get("base_classes") or []) if b],
                    "content_patterns": patterns,
                }
            )
        compiled.sort(key=lambda r: (-r["priority"], r["order"]))
        return compiled

    @staticmethod
    def _compile_contracts(raw_contracts: Any) -> Dict[str, List[Dict[str, Any]]]:
        compiled: Dict[str, List[Dict[str, Any]]] = {cat: [] for cat in CONTRACT_CATEGORIES}
        if not isinstance(raw_contracts, dict):
            return compiled
        for cat in CONTRACT_CATEGORIES:
            entries = raw_contracts.get(cat, [])
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if isinstance(entry, str):
                    entry = {"pattern": entry}
                if not isinstance(entry, dict) or not entry.get("pattern"):
                    continue
                rx = _safe_compile(entry["pattern"], re.MULTILINE | re.IGNORECASE)
                if rx is None:
                    continue
                compiled[cat].append(
                    {
                        "regex": rx,
                        "languages": {str(l).lower() for l in (entry.get("languages") or []) if l},
                        "path_globs": [str(g).replace("\\", "/") for g in (entry.get("path_globs") or []) if g],
                    }
                )
        return compiled

    @staticmethod
    def _normalize_synonyms(raw_synonyms: Any) -> Dict[str, List[str]]:
        if not isinstance(raw_synonyms, dict):
            return {}
        out: Dict[str, List[str]] = {}
        for key, vals in raw_synonyms.items():
            k = str(key).strip().lower()
            if not k or not isinstance(vals, list):
                continue
            cleaned = _dedupe([str(v).strip().lower() for v in vals if str(v).strip()], limit=20)
            if cleaned:
                out[k] = cleaned
        return out

    def is_entry_point(self, rel_path: str) -> bool:
        norm = rel_path.replace("\\", "/")
        low = norm.lower()
        name = Path(norm).name.lower()
        for pat in self.entry_points:
            pat_low = pat.lower()
            if low == pat_low or fnmatch.fnmatch(low, pat_low) or fnmatch.fnmatch(name, pat_low):
                return True
        return False

    def infer_role(
        self,
        rel_path: str,
        language: str,
        content: str,
        extracted: Dict[str, Any],
    ) -> Optional[str]:
        if not self.roles:
            return None
        norm = rel_path.replace("\\", "/")
        low_path = norm.lower()
        stem = Path(norm).stem.lower()
        lang_low = (language or "").lower()
        bases_text = " ".join(
            str(c.get("base", ""))
            for c in extracted.get("classes", [])
            if isinstance(c, dict) and c.get("base")
        ).lower()

        for rule in self.roles:
            if rule["languages"] and lang_low not in rule["languages"]:
                continue

            checks: List[bool] = []
            if rule["path_globs"]:
                checks.append(
                    any(fnmatch.fnmatch(low_path, g.lower()) for g in rule["path_globs"])
                )
            if rule["filename_suffixes"]:
                checks.append(any(stem.endswith(suf) for suf in rule["filename_suffixes"]))
            if rule["base_classes"]:
                checks.append(any(b in bases_text for b in rule["base_classes"]))
            if rule["content_patterns"]:
                checks.append(any(rx.search(content) is not None for rx in rule["content_patterns"]))

            if not checks:
                continue
            matched = all(checks) if rule["match_mode"] == "all" else any(checks)
            if matched:
                return rule["label"]
        return None

    def extract_contracts(
        self,
        rel_path: str,
        language: str,
        content: str,
    ) -> Dict[str, List[str]]:
        if not self.loaded:
            return {}
        norm = rel_path.replace("\\", "/").lower()
        lang_low = (language or "").lower()
        result: Dict[str, List[str]] = {}

        for cat in CONTRACT_CATEGORIES:
            values: List[str] = []
            for rule in self.contracts.get(cat, []):
                if rule["languages"] and lang_low not in rule["languages"]:
                    continue
                if rule["path_globs"] and not any(fnmatch.fnmatch(norm, g.lower()) for g in rule["path_globs"]):
                    continue
                for match in rule["regex"].finditer(content):
                    gd = match.groupdict()
                    if gd.get("method") and gd.get("value"):
                        values.append(f"{gd['method'].upper()} {gd['value']}")
                    elif gd.get("iface") and gd.get("impl"):
                        values.append(f"{gd['iface']} -> {gd['impl']}")
                    elif gd.get("value"):
                        values.append(gd["value"])
                    elif match.groups():
                        joined = " ".join(g.strip() for g in match.groups() if g and g.strip())
                        if joined:
                            values.append(joined)
                    else:
                        values.append(match.group(0))
            deduped = _dedupe(values, limit=25)
            if deduped:
                result[cat] = deduped
        return result
