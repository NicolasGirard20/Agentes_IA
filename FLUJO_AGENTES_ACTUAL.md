# Flujo actual de agentes

Diagrama construido a partir de los archivos actuales en
`general/gemini/.gemini/config/agents/`.

```mermaid
flowchart TD
    IN(["Solicitud del usuario"]) --> ENTRY{"Agente principal\n(mainAgent: true)"}

    ENTRY -->|"Flujo normal"| ORCH["orchestrator\nCoordina plan, ejecución y auto-commit/push"]
    ENTRY -->|"Suite o análisis independiente"| TEST_DIRECT["test\nCrea/edita o analiza tests (test/unit-test y test/e2e)"]

    %% Ruta bajo demanda de test desde orchestrator
    ORCH -->|"Solo si el usuario pide\ncrear o analizar tests"| TEST_SUB["test (subagent)"]
    TEST_SUB --> TEST_CHG{"¿Creó/editó archivos\ny pasaron los tests?"}
    TEST_CHG -->|"No (solo análisis)"| END_TEST(["Reporte de análisis al usuario"])
    TEST_CHG -->|"Sí"| TEST_COMMIT_ASK{"orchestrator pregunta:\nCommit + Push / Dejar sin commit"}
    TEST_COMMIT_ASK -->|"Commit + Push"| VC
    TEST_COMMIT_ASK -->|"Dejar sin commit"| END_TEST

    %% Flujo principal: orchestrator -> planner
    ORCH -->|"1. Invoca (inherit)"| PLAN["planner (subagent)\nDescubre archivos con rag-json o búsqueda directa\nDefine Execution Mode: simple | parallel"]
    PLAN --> PLAN_AMB{"¿Ambigüedades críticas?"}
    PLAN_AMB -->|"Sí"| CLARIFY["orchestrator pregunta al usuario\ny reenvía respuestas a planner"]
    CLARIFY --> PLAN
    PLAN_AMB -->|"No"| PLAN_OUT["Plan dividido en tareas\n(Execution Mode, Depends on, Writable files, Complexity, Commit, Final Checks incl. tests existentes)"]

    PLAN_OUT --> APPROVE{"2. ¿Usuario aprueba el plan?"}
    APPROVE -->|"No: pide cambios"| PLAN
    APPROVE -->|"Sí + Mode: simple"| BS["build-simple (flash, subagent)\nEdita directamente sin agy CLI\n(<=3 tareas relacionadas, <=5 archivos)"]
    APPROVE -->|"Sí + Mode: parallel"| BO["build-orquestor-cli (flash, subagent)\nDespacha olas de workers agy CLI (--sandbox, máx. 5)"]

    %% Ejecución de builders
    BS --> CHK{"3. ¿DONE + Final Checks\n(incl. tests existentes) OK?"}
    BO --> AGY["Workers headless agy CLI\n1 retry con modelo superior si FAILED"]
    AGY --> BO_FINAL["Final Checks (solo si todo DONE)"]
    BO_FINAL --> CHK

    CHK -->|"Fallo / Bloqueo"| FAIL_ASK{"orchestrator pregunta al usuario"}
    FAIL_ASK -->|"Retry failed tasks"| ORCH
    FAIL_ASK -->|"Re-plan with planner (incremental)"| PLAN
    FAIL_ASK -->|"Stop here"| END_STOP(["Fin sin commit"])

    %% Auto-commit y auto-push
    CHK -->|"Éxito total"| VC["4. vc-commit.ps1 (automático, sin preguntar)\npush: true\n• simple: 1 commit consolidado\n• parallel: 1 commit por tarea\n• sin remoto: commit local OK (pushed: false)"]
    VC --> VC_RES{"¿Pre-checks y commit OK?"}
    VC_RES -->|"No"| VC_ERR(["STATUS: BLOCKED / ERROR"])
    VC_RES -->|"Sí"| END_DONE(["Reporte final con hashes y estado de push"])

    classDef agent fill:#e8f1fb,stroke:#2563eb,color:#111827;
    classDef decision fill:#fff7ed,stroke:#ea580c,color:#111827;
    classDef stop fill:#fef2f2,stroke:#dc2626,color:#111827;
    class ORCH,PLAN,BS,BO,AGY,BO_FINAL,VC,TEST_DIRECT,TEST_SUB agent;
    class ENTRY,PLAN_AMB,APPROVE,CHK,FAIL_ASK,VC_RES,TEST_CHG,TEST_COMMIT_ASK decision;
    class END_STOP,VC_ERR stop;
```

## Lectura fiel del flujo

- **`orchestrator`** es el único coordinador principal (`mainAgent: true`, `subagent: false`): no inspecciona código, no escribe planes ni edita archivos del proyecto (solo escribe `<artifact-dir>\commit-manifest.json` y ejecuta `vc-commit.ps1`). No usa watchdogs (`schedule`) ni artefacto `workers-status.md`. Rutea según `Execution Mode` (`simple` → `build-simple`, `parallel` → `build-orquestor-cli`), auto-commitea y pushea tras éxito total, y solo llama a `test` bajo pedido explícito del usuario.
- **`planner`** (`mainAgent: false`, `subagent: true`) descubre archivos con `rag-json` o búsqueda directa acotada (`rg` / `Select-String` / `Get-ChildItem`), define **`Execution Mode: simple | parallel`** (`simple`: `<= 3` tareas relacionadas/secuenciales, `<= 5` archivos, complejidad `low`/`medium`, con **1 commit consolidado**; `parallel`: `> 3` tareas, `> 5` archivos, tareas independientes paralelizables o complejidad `high`, con **1 commit por tarea**) e incluye los **tests existentes** relevantes en `Final Checks`.
- **`build-simple`** (`model: flash`, `mainAgent: false`, `subagent: true`) implementa cambios pequeños directamente con `read_file`, `edit_file`, `write_file` y `run_command` sin lanzar procesos `agy` CLI headless. Verifica `git status --porcelain -uall` y ejecuta `Checks` + `Final Checks` (incluyendo pruebas existentes).
- **`build-orquestor-cli`** (`model: flash`, `mainAgent: false`, `subagent: true`) es la versión resumida para planes `parallel`: despacha olas de hasta 5 workers `agy` CLI (`--sandbox`, `--output-format json`, `NotificationTimeoutSeconds: 600`), reintenta una vez en `FAILED` escalando modelo (`BLOCKED` no reintenta), ejecuta `Final Checks` solo si todas las tareas terminan `DONE` y reporta directamente a `orchestrator` sin `workers-status.md`.
- **`vc-commit.ps1`** (`agents/scripts/vc-commit.ps1`) se ejecuta automáticamente tras éxito total de `build-simple` o `build-orquestor-cli` con `"push": true`. Valida archivos sensibles e índice limpio, crea los commits del manifiesto y, si no hay ningún remoto Git configurado, finaliza con `OK` (`pushed: false`, `No git remote configured; committed locally only.`). Si hay remoto, ejecuta `git push` (o `git push -u <remote> HEAD`).
- **`test`** (`mainAgent: true`, `subagent: true`) permanece fuera del flujo normal, pero puede usarse standalone o ser invocado por `orchestrator` cuando el usuario lo pida. Soporta dos modos: **Creación/Edición** (`test/unit-test/`, `test/e2e/`, `ui-skills` y `CodeRabbit CLI`) y **Análisis/Diagnóstico** (solo lectura, reportando `Archivos modificados: ninguno`). Cuando `orchestrator` lo llama y `test` creó/modificó archivos que pasaron, pregunta al usuario si desea commitear + pushear o dejarlos sin commit.
- **`verifier`** fue eliminado del flujo en `general/gemini/.gemini/config/agents/`.

## Fuentes

- `general/gemini/.gemini/config/agents/orchestrator.md`
- `general/gemini/.gemini/config/agents/planner.md`
- `general/gemini/.gemini/config/agents/build-simple.md`
- `general/gemini/.gemini/config/agents/build-orquestor-cli.md`
- `general/gemini/.gemini/config/agents/test.md`
- `general/gemini/.gemini/config/agents/scripts/vc-commit.ps1`
- `general/gemini/.gemini/antigravity-cli/settings.json`
