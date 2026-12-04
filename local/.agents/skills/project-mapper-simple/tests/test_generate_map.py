#!/usr/bin/env python3
"""Fast regression checks for the compact project map generator."""

import importlib.util
import json
import tempfile
from pathlib import Path


SCRIPT = Path(__file__).parents[1] / "scripts" / "generate_map.py"
SPEC = importlib.util.spec_from_file_location("generate_map", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


def test_real_symbols_and_compact_defaults() -> None:
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "src").mkdir()
        (root / "src" / "utils.ts").write_text("export function helper() { return 1; }\n", encoding="utf-8")
        (root / "src" / "main.ts").write_text(
            "import { helper } from '@/utils';\n"
            "const acc = { linkedAccount: true };\n"
            "const catMap = new Map();\n"
            "const DEFAULT_DOLLAR_TYPE = 'USD';\n"
            "const arrow = (value) => value;\n"
            "function declared() { return helper(); }\n",
            encoding="utf-8",
        )
        (root / "src" / "models.py").write_text(
            "linked_account = {}\n\n"
            "async def fetch_data(value):\n    return value\n",
            encoding="utf-8",
        )
        (root / "pnpm-lock.yaml").write_text("should be ignored\n", encoding="utf-8")

        project_map = MODULE.ProjectMapper(root).generate_map()
        functions = {
            symbol["name"]
            for item in project_map["files"]
            for symbol in item.get("functions", [])
        }
        assert functions == {"arrow", "declared", "fetch_data", "helper"}
        assert project_map["total_symbols"] == 4
        assert project_map["dependency_graph"]["src/main.ts"] == ["src/utils.ts"]
        assert "pnpm-lock.yaml" not in {item["path"] for item in project_map["files"]}
        assert all("line" not in symbol for item in project_map["files"] for symbol in item.get("functions", []))
        with_lines = MODULE.ProjectMapper(root, include_lines=True).generate_map()
        assert all("line" in symbol for item in with_lines["files"] for symbol in item.get("functions", []))

        light = MODULE.ProjectMapper(root, light=True).generate_map()
        assert set(light["files"][0]) == {"path", "summary", "imports", "exports", "complexity"}
        json.dumps(light)


def test_csharp_and_extended_file_types() -> None:
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "Controllers").mkdir()
        (root / "Services").mkdir()
        (root / "Models").mkdir()
        (root / "Components").mkdir()

        (root / "Models" / "PedidoDto.cs").write_text(
            "namespace App.Models;\n"
            "public class PedidoDto\n{\n"
            "    public int Id { get; set; }\n"
            "    public string ClienteNombre { get; set; }\n"
            "}\n",
            encoding="utf-8",
        )
        (root / "Services" / "PedidoService.cs").write_text(
            "using App.Models;\n"
            "namespace App.Services;\n"
            "public interface IPedidoService { PedidoDto ObtenerPedido(int id); }\n"
            "public class PedidoService : IPedidoService\n{\n"
            "    public PedidoDto ObtenerPedido(\n"
            "        int id)\n    {\n        return new PedidoDto();\n    }\n"
            "}\n",
            encoding="utf-8",
        )
        (root / "Controllers" / "PedidoController.cs").write_text(
            "using App.Services;\n"
            "namespace App.Controllers;\n"
            "public class PedidoController\n{\n"
            "    private readonly IPedidoService _svc;\n"
            "    public PedidoController(IPedidoService svc) { _svc = svc; }\n"
            "}\n",
            encoding="utf-8",
        )
        (root / "App.csproj").write_text(
            "<Project Sdk=\"Microsoft.NET.Sdk.Web\">\n"
            "  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>\n"
            "  <ItemGroup><PackageReference Include=\"Serilog.AspNetCore\" Version=\"8.0.0\" /></ItemGroup>\n"
            "</Project>\n",
            encoding="utf-8",
        )
        (root / "Components" / "Pedidos.razor").write_text(
            "<h3>Listado de Pedidos</h3>\n@code { }\n",
            encoding="utf-8",
        )
        (root / "docker-compose.yml").write_text(
            "services:\n  api:\n    image: mcr.microsoft.com/dotnet/aspnet:8.0\n",
            encoding="utf-8",
        )
        (root / "worker.go").write_text(
            "// Worker de cola de pedidos\npackage main\nfunc ProcessQueue() {}\n",
            encoding="utf-8",
        )

        pm = MODULE.ProjectMapper(root).generate_map()
        by_path = {f["path"]: f for f in pm["files"]}

        dto = by_path["Models/PedidoDto.cs"]
        assert "ClienteNombre" in dto["keywords"]
        assert dto["classes"][0]["properties"] == ["Id", "ClienteNombre"]

        svc = by_path["Services/PedidoService.cs"]
        assert any(f["name"] == "ObtenerPedido" for f in svc["functions"])

        ctrl = by_path["Controllers/PedidoController.cs"]
        assert "PedidoService" in ctrl["keywords"]
        assert "Services/PedidoService.cs" in pm["dependency_graph"]["Controllers/PedidoController.cs"]

        for p in ("App.csproj", "Components/Pedidos.razor", "docker-compose.yml", "worker.go"):
            assert by_path[p]["summary"], f"Falta summary en {p}"
            assert by_path[p]["context"], f"Falta context en {p}"
            assert by_path[p]["keywords"], f"Faltan keywords en {p}"


def test_profile_and_detect_stack() -> None:
    from profile import detect_stack

    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "app" / "routers").mkdir(parents=True)
        (root / "app" / "models").mkdir(parents=True)
        (root / "requirements.txt").write_text("fastapi==0.115.0\nsqlalchemy>=2.0\n", encoding="utf-8")
        (root / "app" / "entrypoint.py").write_text("app = object()\n", encoding="utf-8")
        (root / "app" / "routers" / "orders_router.py").write_text(
            "import os\n"
            "router = APIRouter()\n"
            "API_KEY = os.getenv('ORDERS_API_KEY')\n"
            "@router.get('/orders')\n"
            "def list_orders():\n    return []\n"
            "@router.post('/orders')\n"
            "def create_order():\n    return {}\n",
            encoding="utf-8",
        )
        (root / "app" / "models" / "order.py").write_text(
            "class Order(Base):\n"
            "    __tablename__ = 'orders'\n",
            encoding="utf-8",
        )

        detected = detect_stack(root)
        assert "FastAPI" in detected["frameworks_detected"]
        assert "SQLAlchemy" in detected["frameworks_detected"]
        assert detected["profile_status"] == "missing"

        profile_file = root / ".agents" / "rules" / "mapper-profile.json"
        profile_file.parent.mkdir(parents=True, exist_ok=True)
        profile_file.write_text(
            json.dumps(
                {
                    "profile_version": 1,
                    "stack": ["fastapi", "sqlalchemy"],
                    "stack_signature": detected["stack_signature"],
                    "entry_points": ["app/entrypoint.py"],
                    "roles": [
                        {
                            "label": "Router API (FastAPI)",
                            "languages": ["python"],
                            "path_globs": ["**/routers/**"],
                            "content_patterns": ["APIRouter\\s*\\(", "[invalid-regex"],
                            "priority": 10,
                        },
                        {
                            "label": "Modelo ORM (SQLAlchemy)",
                            "languages": ["python"],
                            "base_classes": ["Base"],
                            "priority": 5,
                        },
                    ],
                    "contracts": {
                        "endpoints": [
                            {
                                "languages": ["python"],
                                "pattern": r"@router\.(?P<method>get|post)\s*\(\s*['\"](?P<value>[^'\"]+)['\"]",
                            }
                        ],
                        "data_access": [
                            {
                                "languages": ["python"],
                                "pattern": r"__tablename__\s*=\s*['\"](?P<value>[^'\"]+)['\"]",
                            }
                        ],
                        "config_keys": [
                            {
                                "languages": ["python"],
                                "pattern": r"os\.getenv\s*\(\s*['\"](?P<value>[A-Z0-9_]+)['\"]",
                            }
                        ],
                    },
                    "synonyms": {"pedido": ["orden", "compra"]},
                }
            ),
            encoding="utf-8",
        )

        assert detect_stack(root)["profile_status"] == "up_to_date"

        pm = MODULE.ProjectMapper(root).generate_map()
        by_path = {f["path"]: f for f in pm["files"]}

        assert "app/entrypoint.py" in pm["architecture"]["entry_points"]
        assert pm["metadata"]["profile_used"] == ".agents/rules/mapper-profile.json"
        assert pm["metadata"]["synonyms"]["pedido"] == ["orden", "compra"]

        router_item = by_path["app/routers/orders_router.py"]
        assert router_item["role"] == "Router API (FastAPI)"
        assert router_item["content_hash"]
        assert router_item["contracts"]["endpoints"] == ["GET /orders", "POST /orders"]
        assert router_item["contracts"]["config_keys"] == ["ORDERS_API_KEY"]

        model_item = by_path["app/models/order.py"]
        assert model_item["role"] == "Modelo ORM (SQLAlchemy)"
        assert model_item["contracts"]["data_access"] == ["orders"]


def test_llm_enricher_and_hash_cache() -> None:
    from unittest.mock import patch
    import llm_enricher

    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "src").mkdir()
        body = "\n".join([f"def step_{i}(x):\n    return x + {i}" for i in range(12)]) + "\n"
        (root / "src" / "billing.py").write_text(body, encoding="utf-8")
        cache_path = root / ".agents" / "rules" / ".llm_summary_cache.json"

        fake_response = {
            "choices": [
                {
                    "message": {
                        "content": json.dumps(
                            {
                                "summary": "Calcula facturación escalonada de pedidos.",
                                "business_context": "Aplica reglas de recargos y descuentos por tramo para liquidación mensual.",
                                "domain_keywords": ["facturacion", "liquidacion", "recargos"],
                            }
                        )
                    }
                }
            ]
        }

        with patch.object(llm_enricher, "_post_openrouter", return_value=fake_response) as mock_post:
            pm1 = MODULE.ProjectMapper(
                root,
                llm_summaries=True,
                llm_api_key="fake-key",
                llm_cache_path=cache_path,
            ).generate_map()
            assert mock_post.call_count == 1
            assert pm1["metadata"]["llm_enrichment"]["model"] == "deepseek/deepseek-v3.2"
            assert pm1["metadata"]["llm_enrichment"]["generated"] == 1
            billing = pm1["files"][0]
            assert billing["summary"] == "Calcula facturación escalonada de pedidos."
            assert "liquidación mensual" in billing["context"]
            assert "facturacion" in billing["keywords"]

            # Second run with unchanged file must hit cache without calling OpenRouter
            pm2 = MODULE.ProjectMapper(
                root,
                llm_summaries=True,
                llm_api_key="fake-key",
                llm_cache_path=cache_path,
            ).generate_map()
            assert mock_post.call_count == 1
            assert pm2["metadata"]["llm_enrichment"]["cached"] == 1
            assert pm2["files"][0]["summary"] == "Calcula facturación escalonada de pedidos."


def test_incremental_structural_diff_and_noop() -> None:
    from unittest.mock import patch

    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "src").mkdir()
        (root / "src" / "keep.py").write_text("def keep_fn():\n    return 1\n", encoding="utf-8")
        (root / "src" / "edit.py").write_text("def before_fn():\n    return 2\n", encoding="utf-8")
        (root / "src" / "drop.py").write_text("def drop_fn():\n    return 3\n", encoding="utf-8")
        out_dir = root / "out"
        state_path = out_dir / ".mapper_state.json"

        m1 = MODULE.ProjectMapper(root, state_path=state_path)
        map1, changed1 = m1.generate_or_update()
        assert changed1 is True
        assert m1.last_stats["added"] == 3
        assert state_path.is_file()

        # Unchanged run must short-circuit without re-extracting files
        m2 = MODULE.ProjectMapper(root, state_path=state_path)
        with patch.object(m2, "_extract_item", wraps=m2._extract_item) as spy_extract:
            map2, changed2 = m2.generate_or_update(existing_map=map1)
            assert changed2 is False
            assert spy_extract.call_count == 0
            assert m2.last_stats["unchanged"] == 3
            assert m2.last_stats["wrote_map"] is False
            assert map2 is map1

        # Add, edit, and delete files: only touched paths are extracted
        (root / "src" / "drop.py").unlink()
        (root / "src" / "edit.py").write_text(
            "from .keep import keep_fn\ndef after_fn():\n    return keep_fn()\n",
            encoding="utf-8",
        )
        (root / "src" / "added.py").write_text("def added_fn():\n    return 4\n", encoding="utf-8")

        m3 = MODULE.ProjectMapper(root, state_path=state_path)
        with patch.object(m3, "_extract_item", wraps=m3._extract_item) as spy_extract:
            map3, changed3 = m3.generate_or_update(existing_map=map1)
            assert changed3 is True
            assert spy_extract.call_count == 2  # edit.py and added.py only
            assert m3.last_stats["unchanged"] == 1
            assert m3.last_stats["modified"] == 1
            assert m3.last_stats["added"] == 1
            assert m3.last_stats["deleted"] == 1

        by_path = {f["path"]: f for f in map3["files"]}
        assert set(by_path.keys()) == {"src/added.py", "src/edit.py", "src/keep.py"}
        assert [f["name"] for f in by_path["src/edit.py"]["functions"]] == ["after_fn"]
        assert "src/keep.py" in map3["dependency_graph"]["src/edit.py"]


def test_incremental_llm_rename_checkpoint_and_only_missing() -> None:
    from unittest.mock import patch
    import llm_enricher

    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "src").mkdir()
        body_a = "\n".join([f"def alpha_{i}(x):\n    return x + {i}" for i in range(12)]) + "\n"
        body_b = "\n".join([f"def beta_{i}(x):\n    return x * {i}" for i in range(12)]) + "\n"
        (root / "src" / "alpha.py").write_text(body_a, encoding="utf-8")
        (root / "src" / "beta.py").write_text(body_b, encoding="utf-8")

        out_dir = root / "out"
        cache_path = out_dir / ".llm_summary_cache.json"
        state_path = out_dir / ".mapper_state.json"

        # 1. Generate initial structural map without LLM
        m_init = MODULE.ProjectMapper(root, llm_cache_path=cache_path, state_path=state_path)
        map_init, _ = m_init.generate_or_update()

        calls = []

        def fake_post(payload, api_key):
            user_prompt = payload["messages"][1]["content"]
            calls.append(user_prompt)
            if "src/beta.py" in user_prompt and len(calls) == 2:
                raise RuntimeError("transient failure")
            label = "Alpha" if "alpha" in user_prompt else "Beta"
            return {
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "summary": f"Resumen {label}.",
                                    "business_context": f"Contexto de negocio {label}.",
                                    "domain_keywords": [label.lower(), "dominio"],
                                }
                            )
                        }
                    }
                ]
            }

        # 2. --only-missing-llm with partial failure must checkpoint alpha.py
        with patch.object(llm_enricher, "_post_openrouter", side_effect=fake_post):
            m_partial = MODULE.ProjectMapper(
                root,
                only_missing_llm=True,
                llm_workers=1,
                llm_api_key="fake-key",
                llm_cache_path=cache_path,
                state_path=state_path,
            )
            map_partial, changed_partial = m_partial.generate_or_update(existing_map=map_init)
            assert changed_partial is True
            assert m_partial.last_stats["llm_stats"]["generated"] == 1
            assert m_partial.last_stats["llm_stats"]["failed"] == 1
            cached_raw = json.loads(cache_path.read_text(encoding="utf-8"))
            assert any(k.endswith("::src/alpha.py") for k in cached_raw)

            # 3. Retry --only-missing-llm: only beta.py should hit OpenRouter
            m_retry = MODULE.ProjectMapper(
                root,
                only_missing_llm=True,
                llm_workers=1,
                llm_api_key="fake-key",
                llm_cache_path=cache_path,
                state_path=state_path,
            )
            map_complete, changed_retry = m_retry.generate_or_update(existing_map=map_partial)
            assert changed_retry is True
            assert len(calls) == 3  # 2 initial + 1 retry for beta.py only
            assert m_retry.last_stats["llm_stats"]["cached"] == 1
            assert m_retry.last_stats["llm_stats"]["generated"] == 1

        # 4. Rename alpha.py -> alpha_v2.py (same content): reuse by content_hash + prune old key
        (root / "src" / "alpha.py").unlink()
        (root / "src" / "alpha_v2.py").write_text(body_a, encoding="utf-8")

        with patch.object(llm_enricher, "_post_openrouter", side_effect=fake_post):
            m_rename = MODULE.ProjectMapper(
                root,
                llm_summaries=True,
                llm_api_key="fake-key",
                llm_cache_path=cache_path,
                state_path=state_path,
            )
            map_renamed, changed_rename = m_rename.generate_or_update(existing_map=map_complete)
            assert changed_rename is True
            assert len(calls) == 3  # zero new LLM calls on rename
            assert m_rename.last_stats["llm_stats"]["cached"] == 2
            cached_after_rename = json.loads(cache_path.read_text(encoding="utf-8"))
            assert not any(k.endswith("::src/alpha.py") for k in cached_after_rename)
            assert any(k.endswith("::src/alpha_v2.py") for k in cached_after_rename)

            # 5. Delete cache file and run --full --llm-summaries: hydrates from map_renamed
            cache_path.unlink()
            m_hydrate = MODULE.ProjectMapper(
                root,
                full=True,
                llm_summaries=True,
                llm_api_key="fake-key",
                llm_cache_path=cache_path,
                state_path=state_path,
            )
            map_hydrated, _ = m_hydrate.generate_or_update(existing_map=map_renamed)
            assert len(calls) == 3  # hydrated from existing_map without API calls
            assert m_hydrate.last_stats["llm_stats"]["cached"] == 2

            # 6. --refresh-llm --paths src/alpha_v2.py regenerates only alpha_v2.py
            m_refresh = MODULE.ProjectMapper(
                root,
                refresh_llm=True,
                target_paths=["src/alpha_v2.py"],
                llm_api_key="fake-key",
                llm_cache_path=cache_path,
                state_path=state_path,
            )
            m_refresh.generate_or_update(existing_map=map_hydrated)
            assert len(calls) == 4
            assert m_refresh.last_stats["llm_stats"]["generated"] == 1
            assert m_refresh.last_stats["llm_stats"]["cached"] == 1


if __name__ == "__main__":
    test_real_symbols_and_compact_defaults()
    test_csharp_and_extended_file_types()
    test_profile_and_detect_stack()
    test_llm_enricher_and_hash_cache()
    test_incremental_structural_diff_and_noop()
    test_incremental_llm_rename_checkpoint_and_only_missing()
    print("project mapper smoke test: ok")