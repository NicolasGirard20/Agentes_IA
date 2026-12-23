# Monitor de Tokens (Docker)

Contenedor liviano basado en `node:22-alpine` que expone el dashboard **agy Monitor v2** (`public/index.html`) y su API REST (`src/server.js`) leyendo las sesiones de Antigravity en modo **solo lectura**.

## Estructura

```text
monitor-tokens/
├── public/
│   └── index.html          # UI (ex simulador/agy-tokens-v2.html)
├── src/
│   └── server.js           # Servidor HTTP + API (sin dependencias externas)
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── .env.example
└── README.md
```

## Uso rápido

1. (Opcional) Copiá `.env.example` a `.env` y ajustá `PORT` o `AGY_BRAIN_HOST_DIR` si tu carpeta `brain` está en otra ruta.
2. Levantá el contenedor desde esta carpeta:

```bash
cd monitor-tokens
docker compose up -d --build
```

3. Abrí el dashboard en:

- `http://localhost:3737`
- Healthcheck: `http://localhost:3737/api/health`

## Comandos útiles

```bash
# Ver logs
docker compose logs -f

# Reiniciar
docker compose restart

# Detener y eliminar el contenedor
docker compose down
```

## Notas sobre `agy` CLI dentro de Docker

Esta versión prioriza una imagen minimalista (`node:22-alpine`, usuario no-root `node`, volumen `:ro`).

- **Funcionan al 100%**: Dashboard General, Detalle de Sesión, Resumen Global y Diagnóstica heurística (puntaje, buenas/malas prácticas, comparación A vs B, curvas y diffs).
- **Funciones opcionales que requieren `agy` CLI en el entorno**:
  - `agy models`: degrada automáticamente a **"solo historial"** si el binario no está presente.
  - Botón **Análisis Cualitativo Bajo Demanda (`agy liviano`)**: requiere tener `agy` instalado y autenticado (o delegarlo a un bridge en el host).
      - Ejecutar el bride en segundo plan en el host: `node monitor-tokens/agy-bridge.js`

## Ejecución local sin Docker

```bash
node src/server.js
```
