# Monitor de Tokens (Docker)

Contenedor liviano basado en `node:22-alpine` que expone el dashboard **agy Monitor v2** (`public/index.html`) y su API REST (`src/server.js`) leyendo las sesiones de Antigravity en modo **solo lectura**.

## Estructura

```text
monitor-tokens/
├── public/
│   └── index.html          # UI (ex simulador/agy-tokens-v2.html)
├── src/
│   └── server.js           # Servidor HTTP + API (sin dependencias externas)
├── agy-bridge.js           # Puente HTTP en el host hacia el CLI `agy`
├── up.js                   # Launcher multiplataforma: levanta Docker + agy-bridge
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── .env.example
└── README.md
```

## Uso rápido

1. (Opcional) Copiá `.env.example` a `.env` si querés cambiar `PORT`, `LIGHT_MODEL` o `AGY_BRAIN_HOST_DIR`. Por defecto `docker-compose.yml` detecta automáticamente la carpeta `brain` usando `$HOME` (Linux/macOS) o `%USERPROFILE%` (Windows).
2. Levantá el contenedor (funciona igual en Linux y Windows). Con `up.js` se levanta el contenedor **y** también inicia automáticamente el puente `agy-bridge` en segundo plano si no está corriendo:

```bash
# Recomendado (levanta Docker + puente agy-bridge)
node monitor-tokens/up.js

# O directo con Docker Compose (sin iniciar agy-bridge automáticamente)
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
    - **Automático**: `node monitor-tokens/up.js` lo inicia en segundo plano (puerto `3738`, o `AGY_BRIDGE_PORT`) si no está activo, guarda el log en el directorio temporal del SO (`agy-bridge.log`) y muestra el PID junto al comando para detenerlo (`kill <pid>` en Linux/macOS o `taskkill /PID <pid> /F` en Windows).
    - **Manual**: si levantás directo con `docker compose up`, ejecutá el bridge en el host: `node monitor-tokens/agy-bridge.js`

## Ejecución local sin Docker

```bash
node src/server.js
```
