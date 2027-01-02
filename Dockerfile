FROM node:24-bookworm-slim AS node-base
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates util-linux \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM node-base AS dependencies
COPY package*.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/config/package.json packages/config/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/ui/package.json packages/ui/
RUN --mount=type=secret,id=build_ca \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi \
    && npm ci --no-audit --no-fund \
    && chmod a+r package*.json apps/*/package.json packages/*/package.json

FROM dependencies AS migrate
COPY --chown=node:node docker/*-grants.sql docker/
COPY --chown=node:node packages/db/prisma/ packages/db/prisma/
USER node
CMD ["npm", "run", "-w", "@facturation/db", "db:deploy"]

FROM dependencies AS build
COPY --chown=node:node . .
ENV TURBO_TELEMETRY_DISABLED=1
RUN --mount=type=secret,id=build_ca \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi \
    && npm run build

FROM build AS development
RUN chown -R node:node apps packages && mkdir -p apps/api/storage apps/api/uploads \
    && mkdir -p node_modules/.vite-temp && chown node:node apps/api/storage apps/api/uploads node_modules/.vite-temp
USER node

FROM build AS api-dependencies
RUN npm prune --offline --omit=dev --ignore-scripts --no-audit --no-fund

FROM node-base AS api
ENV NODE_ENV=production
COPY --from=api-dependencies /app/node_modules/ node_modules/
COPY --from=build /app/node_modules/.prisma/ node_modules/.prisma/
COPY --from=build --chown=node:node /app/packages/core/package.json packages/core/
COPY --from=build --chown=node:node /app/packages/core/dist/ packages/core/dist/
COPY --from=build --chown=node:node /app/packages/db/package.json packages/db/
COPY --from=build --chown=node:node /app/packages/db/dist/ packages/db/dist/
WORKDIR /app/apps/api
COPY --from=build --chown=node:node /app/apps/api/dist/ dist/
RUN mkdir storage uploads && chown node:node storage uploads
USER node
# Le verrou du rappel doit fonctionner avec le compte de l’API.
RUN /usr/bin/flock -n 3 3<storage
EXPOSE 4001
CMD ["node", "dist/main.js"]

FROM caddy:2-alpine AS web
ENV NODE_ENV=production
COPY docker/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist/ /srv/
RUN chmod -R a+rX /srv && chmod a+r /etc/caddy/Caddyfile
USER 1000:1000
EXPOSE 8080
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
