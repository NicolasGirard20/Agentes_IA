#!/usr/bin/env python3
"""Analiza precisión y ruido de rag-json cruzando queries.jsonl, feedback.jsonl y transcript.jsonl.

Python stdlib puro (sin Qdrant ni API key). Compatible con Windows y Linux.

Uso:
  python analyze_rag_feedback.py --project . --report RAG_REPORT.md
  python analyze_rag_feedback.py --project . --transcript ruta/transcript.jsonl
  python analyze_rag_feedback.py --project . --auto-transcript --suggest-overrides draft-overrides.json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

QUERY_ID_RX = re.compile(r"\[query_id:\s*([A-Za-z0-9_-]{6,})\]")
JSON_QID_RX = re.compile(r'"query_id"\s*:\s*"([A-Za-z0-9_-]{6,})"')
RAG_CMD_RX = re.compile(r"(?:rag\.sh|search_readme_openrouter\.py)", re.IGNORECASE)
FALLBACK_SEARCH_RX = re.compile(r"\b(?:rg|ripgrep|grep|select-string|findstr|get-childitem|find)\b", re.IGNORECASE)


def norm_path(value: str, project_root: Path | None = None) -> str:
    raw = str(value or "").strip().strip('"').strip("'").replace("\\", "/")
    if not raw:
        return ""
    if project_root is not None:
        try:
            root_resolved = project_root.resolve()
            root_str = root_resolved.as_posix().rstrip("/")
            if raw.lower().startswith(root_str.lower() + "/"):
                raw = raw[len(root_str) + 1:]
            else:
                raw_path = Path(raw)
                if raw_path.is_absolute():
                    resolved_str = raw_path.resolve().as_posix()
                    if resolved_str.lower().startswith(root_str.lower() + "/"):
                        raw = resolved_str[len(root_str) + 1:]
        except OSError:
            pass
    while raw.startswith("./"):
        raw = raw[2:]
    return raw


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    rows: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                rows.append(obj)
        except json.JSONDecodeError:
            continue
    return rows


def load_max_files_before_rag(project_root: Path) -> int:
    rules_path = project_root / ".agents" / "rules" / "coding-rules.json"
    if not rules_path.is_file():
        return 2
    try:
        data = json.loads(rules_path.read_text(encoding="utf-8-sig"))
        val = data.get("search", {}).get("max_files_before_rag", 2)
        return max(1, int(val))
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        return 2


def discover_transcripts(project_root: Path, max_files: int = 12, scan_limit: int = 45) -> list[Path]:
    """Busca transcripts recientes en Antigravity que mencionen el proyecto (stat primero, lectura mínima)."""
    home = Path.home()
    candidates_roots = [
        home / ".gemini" / "antigravity-cli" / "brain",
        home / ".gemini" / "antigravity" / "brain",
    ]
    stat_list: list[tuple[float, Path]] = []
    for base in candidates_roots:
        if not base.is_dir():
            continue
        for tp in base.glob("*/.system_generated/logs/transcript.jsonl"):
            try:
                stat_list.append((tp.stat().st_mtime, tp))
            except OSError:
                continue
    stat_list.sort(key=lambda pair: pair[0], reverse=True)

    project_marker = project_root.name.lower()
    matched: list[Path] = []
    for _, tp in stat_list[:scan_limit]:
        try:
            with tp.open("r", encoding="utf-8", errors="ignore") as fh:
                sample = fh.read(65_536).lower()
            if project_marker and project_marker not in sample:
                continue
            matched.append(tp)
            if len(matched) >= max_files:
                break
        except OSError:
            continue
    return matched


def _extract_tool_events(entry: dict[str, Any]) -> list[tuple[str, dict[str, Any], str]]:
    """Extrae pares (tool_name, args, result_text) de formatos comunes de transcript.jsonl."""
    events: list[tuple[str, dict[str, Any], str]] = []
    # Formato directo: {"tool": ..., "args": ..., "output": ...}
    for key in ("tool", "tool_name", "name"):
        if isinstance(entry.get(key), str):
            args = entry.get("args") or entry.get("arguments") or entry.get("input") or {}
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except json.JSONDecodeError:
                    args = {}
            out = entry.get("output") or entry.get("result") or ""
            events.append((entry[key], args if isinstance(args, dict) else {}, str(out)))
            return events

    # Formato tool_calls / function_calls
    for list_key in ("tool_calls", "calls", "actions"):
        calls = entry.get(list_key)
        if isinstance(calls, list):
            for c in calls:
                if not isinstance(c, dict):
                    continue
                name = c.get("name") or c.get("tool") or ""
                args = c.get("args") or c.get("arguments") or c.get("parameters") or {}
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except json.JSONDecodeError:
                        args = {}
                out = c.get("output") or c.get("result") or ""
                if isinstance(name, str) and name:
                    events.append((name, args if isinstance(args, dict) else {}, str(out)))

    # Fallback: buscar tool_use dentro de content list
    content = entry.get("content")
    if isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and block.get("type") in {"tool_use", "function_call"}:
                name = str(block.get("name") or "")
                args = block.get("input") or block.get("args") or {}
                if name:
                    events.append((name, args if isinstance(args, dict) else {}, ""))
    return events


def _unwrap_arg_value(val: Any) -> str:
    if val is None:
        return ""
    if not isinstance(val, str):
        return str(val)
    trimmed = val.strip()
    if (trimmed.startswith('"') and trimmed.endswith('"')) or (trimmed.startswith("'") and trimmed.endswith("'")):
        try:
            parsed = json.loads(trimmed)
            return "" if parsed is None else str(parsed)
        except json.JSONDecodeError:
            return trimmed[1:-1]
    return val


def parse_transcript_signals(
    transcript_paths: list[Path],
    project_root: Path,
    known_qids: set[str],
    max_files_before_rag: int,
) -> tuple[dict[str, dict[str, set[str]]], list[dict[str, Any]]]:
    """Devuelve ({query_id: {used, deps_used, missed}}, [bypass_events]).

    Soporta tanto el esquema real de Antigravity (USER_INPUT / PLANNER_RESPONSE / GENERIC)
    como el formato genérico ({role, tool, args, output}).
    """
    signals: dict[str, dict[str, set[str]]] = defaultdict(
        lambda: {"used": set(), "deps_used": set(), "missed": set()}
    )
    bypasses: list[dict[str, Any]] = []

    _INTERESTING_SUBSTRS = (
        "USER_INPUT", "PLANNER_RESPONSE", "GENERIC",
        "tool_calls", '"role"', "run_command", "read_file",
        "edit_file", "write_file", "view_file", "query_id",
    )

    for tp in transcript_paths:
        active_qid: str | None = None
        saw_fallback_search = False
        pre_rag_reads: list[str] = []
        last_cmd_is_rag = False
        pending_queue: list[str] = []

        try:
            fh = tp.open("r", encoding="utf-8", errors="replace")
        except OSError:
            continue

        with fh:
            for raw_line in fh:
                line = raw_line.strip()
                if not line:
                    continue
                if not last_cmd_is_rag and not any(tok in line for tok in _INTERESTING_SUBSTRS):
                    continue
                # Omitir JSON.parse en GENERIC enormes si no esperamos salida de rag.sh
                if '"type":"GENERIC"' in line or '"type": "GENERIC"' in line:
                    slot = pending_queue.pop(0) if pending_queue else ""
                    if slot != "rag" and not last_cmd_is_rag:
                        continue
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(row, dict):
                    continue

                ev_type = str(row.get("type", "")).upper()
                role = str(row.get("role", "")).lower()

                # Resetear ventana en mensaje de usuario (ambos esquemas)
                if ev_type == "USER_INPUT" or role == "user":
                    active_qid = None
                    saw_fallback_search = False
                    pre_rag_reads = []
                    last_cmd_is_rag = False
                    pending_queue = []
                    continue

                # Esquema Antigravity: salida de tool en evento GENERIC
                if ev_type == "GENERIC" and isinstance(row.get("content"), str):
                    content_text = row["content"]
                    if last_cmd_is_rag:
                        m = QUERY_ID_RX.search(content_text) or JSON_QID_RX.search(content_text)
                        if m and (not known_qids or m.group(1) in known_qids):
                            active_qid = m.group(1)
                            saw_fallback_search = False
                            pre_rag_reads = []
                            last_cmd_is_rag = False
                    continue

                # Esquema genérico: capturar query_id si el evento previo disparó rag.sh
                if last_cmd_is_rag and not ev_type:
                    m = QUERY_ID_RX.search(line) or JSON_QID_RX.search(line)
                    if m and (not known_qids or m.group(1) in known_qids):
                        active_qid = m.group(1)
                        saw_fallback_search = False
                        pre_rag_reads = []
                        last_cmd_is_rag = False

                if ev_type == "PLANNER_RESPONSE":
                    pending_queue = []

                for name, args, out_text in _extract_tool_events(row):
                    lname = name.lower()
                    if lname in {"run_command", "bash", "shell", "execute"}:
                        cmd = _unwrap_arg_value(
                            args.get("CommandLine") or args.get("command") or args.get("cmd") or ""
                        )
                        if RAG_CMD_RX.search(cmd) and "--feedback" not in cmd:
                            last_cmd_is_rag = True
                            if ev_type == "PLANNER_RESPONSE":
                                pending_queue.append("rag")
                            m = QUERY_ID_RX.search(out_text) or JSON_QID_RX.search(out_text)
                            if m and (not known_qids or m.group(1) in known_qids):
                                active_qid = m.group(1)
                                saw_fallback_search = False
                                pre_rag_reads = []
                                last_cmd_is_rag = False
                        else:
                            if ev_type == "PLANNER_RESPONSE":
                                pending_queue.append("other")
                            if FALLBACK_SEARCH_RX.search(cmd):
                                saw_fallback_search = True
                    elif lname in {
                        "read_file", "edit_file", "write_file", "view_file",
                        "write_to_file", "replace_file_content",
                    }:
                        if ev_type == "PLANNER_RESPONSE":
                            pending_queue.append("other")
                        raw_path = _unwrap_arg_value(
                            args.get("Path") or args.get("AbsolutePath") or args.get("TargetFile")
                            or args.get("path") or args.get("file_path") or ""
                        )
                        fpath = norm_path(raw_path, project_root)
                        if not fpath or fpath.startswith(".agents/"):
                            continue
                        if active_qid:
                            bucket = signals[active_qid]
                            if saw_fallback_search:
                                bucket["missed"].add(fpath)
                            else:
                                bucket["used"].add(fpath)
                        else:
                            if fpath not in pre_rag_reads:
                                pre_rag_reads.append(fpath)
                            if len(pre_rag_reads) > max_files_before_rag:
                                bypasses.append({
                                    "transcript": tp.name,
                                    "files_read": list(pre_rag_reads),
                                })
                                pre_rag_reads = []
                    else:
                        if ev_type == "PLANNER_RESPONSE":
                            pending_queue.append("other")

    return signals, bypasses


def classify_failure_action(query_rec: dict[str, Any], missed: list[str], noise_counts: Counter[str]) -> str:
    scores = query_rec.get("scores") or []
    top_dense = max((float(s.get("dense") or 0.0) for s in scores), default=0.0)
    top_lex = max((float(s.get("lexical") or 0.0) for s in scores), default=0.0)
    returned = query_rec.get("returned") or []

    if not returned:
        return "Sin resultados: revisar min_score o agregar sinónimo/resumen LLM al archivo esperado."
    if top_dense >= 0.55 and top_lex < 0.25:
        return "Score semántico alto pero bajo léxico: evaluar subir W_DENSE o agregar sinónimo en rag-overrides.json."
    if missed:
        target = missed[0]
        return f"No coincidió léxicamente: agregar sinónimo en rag-overrides.json o ejecutar generate_map.py --refresh-files {target} --from-feedback."
    if any(noise_counts[f] >= 3 for f in returned):
        return "Archivo repetido como ruido: considerar agregarlo a skip_prefixes en rag-overrides.json."
    return "Revisar resumen/keywords del archivo esperado o ajustar rel_cutoff."


def analyze(
    project_root: Path,
    transcript_paths: list[Path],
) -> dict[str, Any]:
    fb_dir = project_root / ".agents" / "rag-feedback"
    queries = load_jsonl(fb_dir / "queries.jsonl")
    feedback_rows = load_jsonl(fb_dir / "feedback.jsonl")
    max_before_rag = load_max_files_before_rag(project_root)

    fb_by_qid: dict[str, dict[str, set[str] | list[str]]] = defaultdict(
        lambda: {"used": set(), "missed": set(), "reasons": []}
    )
    for row in feedback_rows:
        qid = str(row.get("query_id", "")).strip()
        if not qid:
            continue
        for u in row.get("used") or []:
            fb_by_qid[qid]["used"].add(norm_path(u, project_root))  # type: ignore[union-attr]
        for m in row.get("missed") or []:
            fb_by_qid[qid]["missed"].add(norm_path(m, project_root))  # type: ignore[union-attr]
        reason = str(row.get("reason", "")).strip()
        if reason:
            fb_by_qid[qid]["reasons"].append(reason)  # type: ignore[union-attr]

    known_qids = {str(q.get("query_id", "")).strip() for q in queries if q.get("query_id")}
    tr_signals, bypasses = parse_transcript_signals(
        transcript_paths, project_root, known_qids, max_before_rag
    )

    evaluated = 0
    hits_any = 0
    recall_sum = 0.0
    mrr_sum = 0.0
    noise_sum = 0
    noise_counter: Counter[str] = Counter()
    missed_counter: Counter[str] = Counter()
    failed_queries: list[dict[str, Any]] = []

    daily_buckets: dict[str, dict[str, Any]] = defaultdict(
        lambda: {"date": "", "queries": 0, "evaluated": 0, "hits": 0, "noise": 0}
    )

    for q in queries:
        qid = str(q.get("query_id", "")).strip()
        ts_day = str(q.get("ts", ""))[:10] or "sin-fecha"
        daily_buckets[ts_day]["date"] = ts_day
        daily_buckets[ts_day]["queries"] += 1
        returned = [norm_path(p, project_root) for p in (q.get("returned") or [])]
        deps_returned = {norm_path(p, project_root) for p in (q.get("deps_returned") or [])}
        returned_set = set(returned)

        explicit = fb_by_qid.get(qid)
        tr = tr_signals.get(qid)

        if not explicit and not tr:
            continue

        used_raw = set()
        missed_raw = set()
        if explicit:
            used_raw |= explicit["used"]  # type: ignore[operator]
            missed_raw |= explicit["missed"]  # type: ignore[operator]
        if tr:
            used_raw |= tr["used"]
            for candidate in tr["missed"]:
                if candidate in returned_set:
                    used_raw.add(candidate)
                elif candidate in deps_returned:
                    # Dependencia esperada devuelta en deps:, no es miss ni ruido
                    continue
                else:
                    missed_raw.add(candidate)

        useful_hits = [f for f in returned if f in used_raw]
        deps_used = sorted(f for f in used_raw if f in deps_returned)
        noise_files = [f for f in returned if f not in used_raw]
        misses = sorted(missed_raw - returned_set)

        if not useful_hits and not misses and not (explicit and explicit["used"] == set() and explicit["missed"]):
            # Sin evidencia suficiente sobre esta consulta
            if not explicit:
                continue

        evaluated += 1
        noise_sum += len(noise_files)
        daily_buckets[ts_day]["evaluated"] += 1
        daily_buckets[ts_day]["noise"] += len(noise_files)
        for nf in noise_files:
            noise_counter[nf] += 1
        for mf in misses:
            missed_counter[mf] += 1

        if useful_hits:
            hits_any += 1
            daily_buckets[ts_day]["hits"] += 1
            for rank, f in enumerate(returned, start=1):
                if f in used_raw:
                    mrr_sum += 1.0 / rank
                    break

        relevant_total = len(set(useful_hits) | set(misses))
        if relevant_total > 0:
            recall_sum += len(set(useful_hits)) / relevant_total

        if misses or not useful_hits:
            failed_queries.append({
                "query_id": qid,
                "query": q.get("query", ""),
                "returned": returned,
                "useful_hits": useful_hits,
                "deps_used": deps_used,
                "missed": misses,
                "reasons": list(explicit["reasons"]) if explicit else [],  # type: ignore[arg-type]
                "action": classify_failure_action(q, misses, noise_counter),
            })

    hit_rate = (hits_any / evaluated) if evaluated else 0.0
    avg_recall = (recall_sum / evaluated) if evaluated else 0.0
    mrr = (mrr_sum / evaluated) if evaluated else 0.0
    avg_noise = (noise_sum / evaluated) if evaluated else 0.0

    suggested_skip = [
        path for path, count in noise_counter.most_common(10) if count >= 3
    ]
    suggested_refresh = [
        path for path, count in missed_counter.most_common(10) if count >= 1
    ]

    timeline = []
    for day in sorted(daily_buckets.keys()):
        b = daily_buckets[day]
        ev_n = b["evaluated"]
        timeline.append({
            "date": day,
            "queries": b["queries"],
            "evaluated": ev_n,
            "hit_rate": round(b["hits"] / ev_n, 4) if ev_n else None,
            "avg_noise": round(b["noise"] / ev_n, 2) if ev_n else None,
        })

    return {
        "project": project_root.name,
        "project_path": str(project_root),
        "total_queries_logged": len(queries),
        "total_feedback_entries": len(feedback_rows),
        "transcripts_scanned": len(transcript_paths),
        "evaluated_queries": evaluated,
        "metrics": {
            "hit_rate_at_k": round(hit_rate, 4),
            "recall_at_k": round(avg_recall, 4),
            "mrr": round(mrr, 4),
            "avg_noise": round(avg_noise, 2),
            "bypass_events": len(bypasses),
        },
        "timeline": timeline,
        "top_failed_queries": failed_queries[:15],
        "top_noise_files": noise_counter.most_common(10),
        "top_missed_files": missed_counter.most_common(10),
        "suggestions": {
            "skip_prefixes_candidates": suggested_skip,
            "refresh_files_candidates": suggested_refresh,
            "threshold_hint": (
                "Subir rel_cutoff (ej. 0.50–0.55) o min_score en rag-overrides.json."
                if evaluated >= 5 and avg_noise >= 2.0
                else "Ruido bajo control."
            ),
        },
    }


def render_markdown(report: dict[str, Any]) -> str:
    m = report["metrics"]
    lines = [
        f"# Reporte RAG Feedback — `{report['project']}`",
        "",
        f"- Consultas registradas (`queries.jsonl`): **{report['total_queries_logged']}**",
        f"- Entradas de feedback explícito: **{report['total_feedback_entries']}**",
        f"- Transcripts analizados: **{report['transcripts_scanned']}**",
        f"- Consultas evaluadas con evidencia: **{report['evaluated_queries']}**",
        "",
        "## Métricas",
        "",
        "| Métrica | Valor |",
        "| :--- | ---: |",
        f"| **Hit Rate @ Top-K** | {m['hit_rate_at_k'] * 100:.1f}% |",
        f"| **Recall @ K** | {m['recall_at_k'] * 100:.1f}% |",
        f"| **MRR** | {m['mrr']:.3f} |",
        f"| **Ruido promedio** (archivos extra/consulta) | {m['avg_noise']:.2f} |",
        f"| **Eventos de bypass** (`> max_files_before_rag`) | {m['bypass_events']} |",
        "",
        f"> **Sugerencia de umbrales:** {report['suggestions']['threshold_hint']}",
        "",
    ]

    if report["top_failed_queries"]:
        lines += [
            "## Top consultas fallidas",
            "",
            "| `query_id` | Query | Misses | Acción sugerida |",
            "| :--- | :--- | :--- | :--- |",
        ]
        for item in report["top_failed_queries"]:
            misses = ", ".join(f"`{p}`" for p in item["missed"]) or "*(sin hit)*"
            qtxt = str(item["query"]).replace("|", "\\|")
            act = str(item["action"]).replace("|", "\\|")
            lines.append(f"| `{item['query_id']}` | {qtxt} | {misses} | {act} |")
        lines.append("")

    if report["top_noise_files"]:
        lines += [
            "## Archivos frecuentes como ruido",
            "",
            "| Archivo | Veces no usado |",
            "| :--- | ---: |",
        ]
        for path, count in report["top_noise_files"]:
            lines.append(f"| `{path}` | {count} |")
        lines.append("")

    refresh = report["suggestions"]["refresh_files_candidates"]
    if refresh:
        joined = ",".join(refresh[:10])
        lines += [
            "## Comando sugerido para `project-mapper-simple`",
            "",
            "```bash",
            f"python .agents/skills/project-mapper-simple/scripts/generate_map.py --project . --output .agents/skills/project-mapper-simple/resources/project_map.json --refresh-files \"{joined}\" --from-feedback",
            "```",
            "",
        ]

    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Analiza feedback y precisión de rag-json.")
    parser.add_argument("--project", "-p", default=".", help="Raíz del proyecto")
    parser.add_argument("--transcript", action="append", default=[], help="Ruta a transcript.jsonl (repetible)")
    parser.add_argument("--auto-transcript", action="store_true", help="Autodetecta transcripts recientes en ~/.gemini/*/brain")
    parser.add_argument("--report", default=None, help="Escribe el reporte en Markdown en la ruta indicada")
    parser.add_argument("--json", action="store_true", help="Imprime el reporte completo en JSON")
    parser.add_argument("--suggest-overrides", default=None, help="Escribe un borrador de rag-overrides.json sugerido")
    args = parser.parse_args(argv)

    project_root = Path(args.project).resolve()
    transcript_paths = [Path(p).resolve() for p in args.transcript if Path(p).is_file()]
    if args.auto_transcript:
        for discovered in discover_transcripts(project_root):
            if discovered not in transcript_paths:
                transcript_paths.append(discovered)

    report = analyze(project_root, transcript_paths)

    if args.report:
        out_path = Path(args.report)
        if not out_path.is_absolute():
            out_path = project_root / out_path
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(render_markdown(report), encoding="utf-8")
        print(f"Reporte generado: {out_path}", file=sys.stderr)

    if args.suggest_overrides:
        ov_path = Path(args.suggest_overrides)
        if not ov_path.is_absolute():
            ov_path = project_root / ov_path
        draft = {
            "skip_prefixes": report["suggestions"]["skip_prefixes_candidates"],
            "synonyms": {},
            "thresholds": {},
            "weights": {},
            "_refresh_files_candidates": report["suggestions"]["refresh_files_candidates"],
        }
        ov_path.parent.mkdir(parents=True, exist_ok=True)
        ov_path.write_text(json.dumps(draft, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Borrador de overrides generado: {ov_path}", file=sys.stderr)

    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(render_markdown(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
