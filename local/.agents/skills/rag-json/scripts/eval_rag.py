#!/usr/bin/env python3
"""Evalúa rag-json contra un dataset ground truth (eval_queries.jsonl) y detecta regresiones.

Formato de eval_queries.jsonl (1 JSON por línea):
  {"query": "flujo de login", "expected": ["src/auth/login.ts", "src/auth/jwt.ts"]}

Modos:
  1. Vivo (Qdrant + OpenRouter, sin contaminar queries.jsonl):
     python eval_rag.py --dataset .agents/rag-feedback/eval_queries.jsonl --project . --config .agents/rules/rag-overrides.json
  2. Offline (sin Qdrant, útil para tests/CI):
     python eval_rag.py --dataset eval.jsonl --predictions preds.jsonl --baseline base.json --fail-on-regression
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def norm_path(value: str) -> str:
    raw = str(value or "").strip().replace("\\", "/")
    while raw.startswith("./"):
        raw = raw[2:]
    return raw


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    if not path.is_file():
        return rows
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        obj = json.loads(line)
        if isinstance(obj, dict):
            rows.append(obj)
    return rows


def score_predictions(
    dataset: list[dict[str, Any]],
    preds_by_query: dict[str, list[str]],
    default_top_k: int = 5,
) -> dict[str, Any]:
    per_query: list[dict[str, Any]] = []
    hits = 0
    recall_sum = 0.0
    mrr_sum = 0.0
    noise_sum = 0

    for idx, item in enumerate(dataset, start=1):
        query = str(item.get("query", "")).strip()
        expected = [norm_path(p) for p in (item.get("expected") or []) if str(p).strip()]
        expected_set = set(expected)
        top_k = int(item.get("top_k", default_top_k))
        returned = [norm_path(p) for p in preds_by_query.get(query, [])][:top_k]

        matched = [f for f in returned if f in expected_set]
        noise = [f for f in returned if f not in expected_set]
        hit = bool(matched)
        recall = (len(set(matched)) / len(expected_set)) if expected_set else 0.0
        rr = 0.0
        for rank, f in enumerate(returned, start=1):
            if f in expected_set:
                rr = 1.0 / rank
                break

        if hit:
            hits += 1
        recall_sum += recall
        mrr_sum += rr
        noise_sum += len(noise)

        per_query.append({
            "id": str(item.get("id", f"q{idx}")),
            "query": query,
            "expected": expected,
            "returned": returned,
            "hit": hit,
            "recall": round(recall, 4),
            "rr": round(rr, 4),
            "noise": len(noise),
        })

    n = len(per_query)
    return {
        "total_queries": n,
        "hit_rate": round(hits / n, 4) if n else 0.0,
        "recall": round(recall_sum / n, 4) if n else 0.0,
        "mrr": round(mrr_sum / n, 4) if n else 0.0,
        "avg_noise": round(noise_sum / n, 2) if n else 0.0,
        "queries": per_query,
    }


def compare_with_baseline(current: dict[str, Any], baseline: dict[str, Any]) -> dict[str, Any]:
    base_by_query = {str(q.get("query", "")): q for q in baseline.get("queries") or []}
    regressions: list[dict[str, Any]] = []
    improvements: list[dict[str, Any]] = []

    for q in current.get("queries") or []:
        key = str(q.get("query", ""))
        prev = base_by_query.get(key)
        if not prev:
            continue
        prev_hit = bool(prev.get("hit"))
        cur_hit = bool(q.get("hit"))
        prev_rec = float(prev.get("recall", 0.0))
        cur_rec = float(q.get("recall", 0.0))
        if (prev_hit and not cur_hit) or (cur_rec < prev_rec - 1e-6):
            regressions.append({
                "query": key,
                "baseline_hit": prev_hit,
                "current_hit": cur_hit,
                "baseline_recall": prev_rec,
                "current_recall": cur_rec,
            })
        elif (not prev_hit and cur_hit) or (cur_rec > prev_rec + 1e-6):
            improvements.append({
                "query": key,
                "baseline_hit": prev_hit,
                "current_hit": cur_hit,
                "baseline_recall": prev_rec,
                "current_recall": cur_rec,
            })

    return {
        "delta_hit_rate": round(current["hit_rate"] - float(baseline.get("hit_rate", 0.0)), 4),
        "delta_recall": round(current["recall"] - float(baseline.get("recall", 0.0)), 4),
        "delta_mrr": round(current["mrr"] - float(baseline.get("mrr", 0.0)), 4),
        "delta_avg_noise": round(current["avg_noise"] - float(baseline.get("avg_noise", 0.0)), 2),
        "regressions": regressions,
        "improvements": improvements,
    }


def _run_live_predictions(
    dataset: list[dict[str, Any]],
    project_root: Path,
    map_path: str | None,
    config_path: str | None,
    top_k_arg: int | None,
    min_score_arg: float | None,
    rel_cutoff_arg: float | None,
    host: str,
    port: int,
) -> dict[str, list[str]]:
    script_dir = Path(__file__).resolve().parent
    if str(script_dir) not in sys.path:
        sys.path.insert(0, str(script_dir))
    import search_readme_openrouter as rag_mod  # noqa: PLC0415

    resolved_map = map_path or rag_mod.find_default_map_path(project_root)
    overrides = rag_mod.load_rag_overrides(project_root, config_path)
    ov_thresh = overrides.get("thresholds") if isinstance(overrides.get("thresholds"), dict) else {}

    top_k = top_k_arg if top_k_arg is not None else int(ov_thresh.get("top_k", 5))
    min_score = min_score_arg if min_score_arg is not None else float(ov_thresh.get("min_score", 0.2))
    rel_cutoff = rel_cutoff_arg if rel_cutoff_arg is not None else float(ov_thresh.get("rel_cutoff", 0.45))

    api_key = os.environ.get("OPENROUTER_API_KEY", "")
    if not api_key:
        raise RuntimeError("Falta OPENROUTER_API_KEY para evaluación en vivo (usar --predictions para modo offline).")

    engine = rag_mod.ProjectMapEngine(
        map_path=resolved_map,
        host=host,
        port=port,
        api_key=api_key,
        overrides=overrides,
    )
    engine.index(force=False, skip_junk=True)

    preds: dict[str, list[str]] = {}
    for item in dataset:
        q = str(item.get("query", "")).strip()
        if not q:
            continue
        k = int(item.get("top_k", top_k))
        results = engine.search(q, top_k=k, min_score=min_score, rel_cutoff=rel_cutoff)
        preds[q] = [str(r.get("file", "")) for r in results if r.get("file")]
    return preds


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluación de precisión y regresiones para rag-json.")
    parser.add_argument("--dataset", required=True, help="Ruta a eval_queries.jsonl")
    parser.add_argument("--project", "-p", default=".", help="Raíz del proyecto")
    parser.add_argument("--map", dest="map_path", default=None, help="Ruta a project_map.json")
    parser.add_argument("--config", dest="config_path", default=None, help="Ruta a rag-overrides.json candidato")
    parser.add_argument("--predictions", default=None, help="JSONL offline con {query, returned}")
    parser.add_argument("--baseline", default=None, help="JSON de evaluación previa para comparar regresiones")
    parser.add_argument("--save-baseline", default=None, help="Guarda el resultado actual como JSON baseline")
    parser.add_argument("--fail-on-regression", action="store_true", help="Sale con código 1 si hay regresiones")
    parser.add_argument("--top-k", type=int, default=None, help="Top-K (override)")
    parser.add_argument("--min-score", type=float, default=None, help="min_score (override)")
    parser.add_argument("--rel-cutoff", type=float, default=None, help="rel_cutoff (override)")
    parser.add_argument("--host", default="localhost", help="Host Qdrant")
    parser.add_argument("--port", type=int, default=6333, help="Puerto Qdrant")
    parser.add_argument("--json", action="store_true", help="Salida JSON")
    args = parser.parse_args(argv)

    project_root = Path(args.project).resolve()
    dataset = load_jsonl(Path(args.dataset))
    if not dataset:
        print(f"ERROR: Dataset vacío o inexistente: {args.dataset}", file=sys.stderr)
        return 1

    if args.predictions:
        preds: dict[str, list[str]] = {}
        for row in load_jsonl(Path(args.predictions)):
            q = str(row.get("query", "")).strip()
            if q:
                preds[q] = [str(x) for x in (row.get("returned") or [])]
    else:
        try:
            preds = _run_live_predictions(
                dataset,
                project_root,
                args.map_path,
                args.config_path,
                args.top_k,
                args.min_score,
                args.rel_cutoff,
                args.host,
                args.port,
            )
        except Exception as exc:
            print(f"ERROR en evaluación en vivo: {exc}", file=sys.stderr)
            return 1

    result = score_predictions(dataset, preds, default_top_k=args.top_k or 5)
    comparison = None
    if args.baseline:
        base_data = json.loads(Path(args.baseline).read_text(encoding="utf-8-sig"))
        comparison = compare_with_baseline(result, base_data)
        result["comparison"] = comparison

    if args.save_baseline:
        out_path = Path(args.save_baseline)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    else:
        print(f"Evaluación ({result['total_queries']} consultas):")
        print(f"  Hit Rate:  {result['hit_rate'] * 100:.1f}%")
        print(f"  Recall:    {result['recall'] * 100:.1f}%")
        print(f"  MRR:       {result['mrr']:.3f}")
        print(f"  Avg Noise: {result['avg_noise']:.2f}")
        if comparison is not None:
            print("Comparación vs baseline:")
            print(
                f"  Δ Hit Rate: {comparison['delta_hit_rate']:+.4f} | "
                f"Δ Recall: {comparison['delta_recall']:+.4f} | "
                f"Δ MRR: {comparison['delta_mrr']:+.4f} | "
                f"Δ Noise: {comparison['delta_avg_noise']:+.2f}"
            )
            print(f"  Mejoras: {len(comparison['improvements'])} | Regresiones: {len(comparison['regressions'])}")
            for reg in comparison["regressions"]:
                print(
                    f"  [REGRESIÓN] '{reg['query']}': "
                    f"recall {reg['baseline_recall']:.2f} -> {reg['current_recall']:.2f}"
                )

    if args.fail_on_regression and comparison is not None and comparison["regressions"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
