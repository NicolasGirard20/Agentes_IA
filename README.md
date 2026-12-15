# Agentes IA — Configuración de Skills

Este repositorio contiene la **configuración de agentes y skills** utilizada para potenciar el flujo de trabajo con IA en proyectos de software.

## Tener encuenta realizar pasos de instalación de plugins de opencode

### Skills disponibles

| Skill | ¿Para qué sirve? |
|-------|------------------|
| `agent-init` | Scaffolding automático al iniciar un proyecto nuevo. Detecta el stack tecnológico y genera `.agents/rules/DESIGN.md` y `PRODUCT_REQUIREMENTS.md`, además de las reglas técnicas. |
| `project-mapper` | Mapea la estructura completa del proyecto, comprime el contexto e inyecta solo lo relevante para cada tarea. |
| `prompt-toolkit` | Biblioteca de **templates de prompts** reutilizables y **validador de seguridad** (longitud, coherencia, detección de inyecciones). |
| `improve-design` | Mejora el formato, la estructura y el diseño visual de documentos manteniendo el contenido original. |
| `mejora-diseno` | Versión en español de `improve-design`. Misma funcionalidad, disponible globalmente. |

### Agentes disponibles

Los agentes son roles especializados que colaboran durante el desarrollo. La configuración de Gemini se encuentra en `general/gemini/.gemini/config/agents/`.

| Agente | Responsabilidad |
|--------|----------------|
| `product-owner` | Define y valida requisitos funcionales, calidad, restricciones y reglas de negocio antes de planificar. |
| `orquestador` | Coordina el flujo completo y delega cada etapa al agente adecuado. |
| `planificador` | Analiza la tarea, revisa el contexto y prepara un plan detallado sin modificar archivos. |
| `arquitecto` | Valida el plan y define la solución técnica, sus límites, riesgos y decisiones de diseño. |
| `constructor` | Implementa la solución, ejecuta las verificaciones locales y propone un commit. |
| `build-orquestor` | Convierte la propuesta del usuario en un plan y divide la implementación entre constructores. |
| `build-constructor` | Subagente que implementa únicamente la tarea que le asigna `build-orquestor`. |
| `tester` | Ejecuta las pruebas relevantes, identifica fallos y reporta riesgos o cobertura pendiente. |
| `buscador` | Investiga información técnica en internet usando fuentes verificables. |
| `default` | Agente general para análisis, implementación y validación, con Git peligroso y comandos de base de datos bloqueados. |

El flujo recomendado es:

```text
orquestador -> product-owner -> planificador -> arquitecto -> constructor -> tester
```

`buscador` se incorpora únicamente cuando la tarea requiere documentación externa, comparar alternativas o verificar una decisión técnica actual. El `orquestador` debe solicitar la aprobación del plan antes de pasar a la arquitectura y la implementación.

Para tareas enfocadas exclusivamente en construir una propuesta, se puede usar
el flujo `build-orquestor -> build-constructor`. El orquestador analiza y
divide el trabajo; el constructor solo implementa las tareas recibidas y
ejecuta sus verificaciones.

Las tareas independientes pueden delegarse concurrentemente a varios
`build-constructor`, agrupadas por niveles de dependencia. Las tareas que
comparten archivos o estado deben ejecutarse secuencialmente.

Cuando todas las tareas terminan correctamente, `build-orquestor` ofrece crear
un commit Git separado por cada tarea. Los commits solo se crean con
aprobación explícita del usuario y mediante el script `vc-commit` (`vc-commit.ps1` / `vc-commit.sh`); no se realiza
un commit combinado automáticamente.

OpenCode también incluye agentes configurados en `general/opencode/.opencode/opencode.json`: `build` para implementar, `plan` para analizar, `quick-review` para revisiones rápidas, `deep-reasoning` para problemas complejos y `git` para operaciones de versionado.

## Configuración global

- **`.opencode/opencode.json`** — Archivo de configuración global de **OpenCode**. Define el modelo por defecto, temperaturas, subagentes especializados (plan, build, review, git) y permisos.

## Inicialización rápida

Para preparar un proyecto nuevo con esta configuración:

```bash
bash .agents/init.sh
```

`init.sh` verifica si existe `.opencode/config.json`; si no, ejecuta el scaffolding de `agent-init`. Luego regenera el mapa del proyecto con `project-mapper` si el mapa existente tiene más de 2 horas. También advierte si falta el validador de `prompt-toolkit`.
