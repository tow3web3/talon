# talon: the bot and its read-only API, for a server. Built from the repository root.
# Settings, the wallet key and the saved state are never copied into the image: they are
# given to the container when it starts (see deploy/docker-compose.yml and docs/hosting.md).
FROM node:24-slim

WORKDIR /app/bot
COPY bot/package.json bot/package-lock.json ./
RUN npm ci && npm cache clean --force
COPY bot/tsconfig.json ./
COPY bot/src ./src
# The bot also serves the website's files, so its own address works as a complete site.
COPY web /app/web

# Any user can run it: nothing is written outside /tmp and the mounted data folder.
ENV HOME=/tmp
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node_modules/.bin/tsx", "src/main.ts"]
