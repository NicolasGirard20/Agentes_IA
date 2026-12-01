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


if __name__ == "__main__":
    test_real_symbols_and_compact_defaults()
    test_csharp_and_extended_file_types()
    print("project mapper smoke test: ok")