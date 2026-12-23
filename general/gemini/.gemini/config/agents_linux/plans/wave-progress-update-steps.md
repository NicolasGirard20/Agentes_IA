# Plan futuro: Avance por wave en `update_steps` del `orchestrator`

> **Estado:** Propuesta / Backlog (no implementado todavía)
> **Alcance:** `orchestrator.md` y `build-orquestor-cli.md` (tanto en `agents/` Windows como en `agents_linux/` Linux/Bash).

## Objetivo

Mostrar en el widget nativo `update_steps` de la sesión principal (`orchestrator`) el avance en vivo **por wave** cuando se ejecutan planes paralelos de múltiples waves, manteniendo **0 turnos extra** en planes simples (`build-simple`) y en planes paralelos de una sola wave.

## Diseño propuesto

### 1. Comportamiento según tipo de plan

- **`Execution Mode: simple`** (`build-simple`) o **`Execution Mode: parallel` con 1 sola wave:**
  - Mantener el checklist corto por fases (5 pasos fijos):
    1. `Plan with planner`
    2. `Confirm plan with user`
    3. `Execute builder`
    4. `Report and verify results`
    5. `Commit and push changes`
  - **Sin mensajes intermedios** → 0 wakeups extra en `orchestrator`.

- **`Execution Mode: parallel` con 2 o más waves:**
  - Al aprobar el plan, `orchestrator` deriva las waves según `Depends on` y actualiza `update_steps` reemplazando `Execute builder` por 1 paso por wave (siempre respetando el límite de **12 pasos** de `update_steps`; si hubiese más de 8 waves, agrupar):
    1. `Plan with planner` (`done`)
    2. `Confirm plan with user` (`done`)
    3. `Wave 1: <resumen corto> (<N> tasks)` (`in_progress`)
    4. `Wave 2: <resumen corto> (<N> tasks)` (`pending`)
    5. `...`
    6. `Report and verify results` (`pending`)
    7. `Commit and push changes` (`pending`)
  - Al cerrarse cada **wave intermedia** (es decir, cuando todavía quedan waves pendientes antes del reporte final), `build-orquestor-cli` envía **un único** `send_message` breve al `orchestrator`:
    ```text
    WAVE_UPDATE: Wave <k> finished (<done>/<total> DONE, <failed> FAILED). Starting Wave <k+1> (<task ids>).
    ```
  - Al recibir `WAVE_UPDATE`, `orchestrator` actualiza `update_steps` (marca Wave `k` como `done` o `failed` y Wave `k+1` como `in_progress`) **sin escribir respuestas largas ni re-explicar el plan** y vuelve a esperar el siguiente evento.
  - La **última wave** no manda `WAVE_UPDATE`: se informa directamente en el reporte final de `build-orquestor-cli`.

### 2. Cambios necesarios por archivo

1. **`build-orquestor-cli.md` (`agents/` y `agents_linux/`):**
   - Agregar `- send_message` en `tools:`.
   - En el paso de ejecución por waves: indicar que, **solo** cuando el plan tenga `>= 2` waves y termine una wave intermedia (con al menos una wave siguiente por lanzar), envíe un único `send_message` compacto (`WAVE_UPDATE: ...`) al `orchestrator`.
   - No enviar `send_message` por tarea individual ni en planes de 1 sola wave.

2. **`orchestrator.md` (`agents/` y `agents_linux/`):**
   - En el paso `4. Execute` (rama `parallel`): si el plan tiene `>= 2` waves, expandir `update_steps` con un paso por wave (sin superar 12 pasos en total) marcando Wave 1 `in_progress` en paralelo con `invoke_subagent`.
   - Agregar regla de manejo de `WAVE_UPDATE`: al recibir un `WAVE_UPDATE` desde `build-orquestor-cli`, limitarse a llamar `update_steps` con el nuevo estado y terminar el turno en silencio / breve para esperar al subagente.

## Impacto estimado en tokens

- **Planes `simple` y `parallel` de 1 wave:** 0 turnos extra (solo ~60–100 tokens fijos de instrucciones en prompt).
- **Planes `parallel` de 3 waves (ej. 8 tareas):** +2 wakeups livianos en `orchestrator` (~3%–5% sobre el total del run; menor aún si los wakeups caen dentro del TTL de prompt caching).
- **Por qué por wave y no por tarea:** evita multiplicar wakeups en el agente principal y respeta cómodamente el tope de 12 pasos de `update_steps`.

## Criterios de verificación al implementar

- [ ] En un plan `simple`, `orchestrator` mantiene 5 pasos y no hay mensajes intermedios.
- [ ] En un plan `parallel` de 1 wave, `build-orquestor-cli` no envía `WAVE_UPDATE`.
- [ ] En un plan `parallel` de 2–3 waves, `orchestrator` tilda cada wave al completarse y el total de pasos nunca excede 12.
- [ ] Si una wave intermedia falla y se saltean waves dependientes, `orchestrator` marca la wave fallida como `failed` y las dependientes como `skipped` al recibir el reporte final.
- [ ] Sincronizar cambios entre `agents/` (Windows) y `agents_linux/` (Linux/Bash).
