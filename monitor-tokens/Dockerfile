FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3737 \
    AGY_BRAIN_DIR=/data/brain \
    LIGHT_MODEL=gemini-4-hydrogen-low

COPY --chown=node:node src ./src
COPY --chown=node:node public ./public

USER node

EXPOSE 3737

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/api/health > /dev/null 2>&1 || exit 1

CMD ["node", "src/server.js"]
