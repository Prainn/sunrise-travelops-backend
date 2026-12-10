FROM node:24.24.0-alpine@sha256:f20c179292581ef2924be1cd1ccbde34a37d485fe5fa4abeca0cb703c3b20b53 AS dependencies
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=sunrise-backend-pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile

FROM dependencies AS production-dependencies
RUN pnpm prune --prod

FROM dependencies AS migration-metadata
COPY tsconfig.json ./
COPY src/migrations ./src/migrations
COPY scripts/check-migration-names.mjs ./scripts/check-migration-names.mjs
RUN node scripts/check-migration-names.mjs --manifest > /migration-manifest.json

FROM scratch AS migration-manifest
COPY --from=migration-metadata /migration-manifest.json /migration-manifest.json

FROM dependencies AS build
COPY nest-cli.json tsconfig.json tsconfig.build.json eslint.config.mjs .prettierrc ./
COPY src ./src
COPY test ./test
COPY ops ./ops
COPY scripts/check-migration-names.mjs ./scripts/check-migration-names.mjs
ARG SUNRISE_BUILD_CHECKS=full
RUN case "$SUNRISE_BUILD_CHECKS" in \
      full) pnpm verify:release ;; \
      hosted-release) pnpm check:migrations && pnpm build ;; \
      *) echo 'Unknown Sunrise build checks' >&2; exit 1 ;; \
    esac && \
    if [ -f ops/whatsapp-backfill/main.cjs ]; then node ops/whatsapp-backfill/build.cjs; fi

FROM node:24.24.0-alpine@sha256:f20c179292581ef2924be1cd1ccbde34a37d485fe5fa4abeca0cb703c3b20b53 AS runtime
# Fetch the same signed Alpine branch from a mirror reachable by the ECS builder.
RUN sed 's#https://dl-cdn.alpinelinux.org/alpine#https://mirrors.aliyun.com/alpine#g' /etc/apk/repositories > /tmp/ocr-repositories && \
    apk --repositories-file /tmp/ocr-repositories add --no-cache tesseract-ocr tesseract-ocr-data-eng tesseract-ocr-data-chi_sim && \
    rm /tmp/ocr-repositories
ENV NODE_ENV=production
WORKDIR /app
ENV OPERATION_LOG_RETRY_DIR=/var/lib/sunrise/operation-log-retry
RUN addgroup -S nodejs && adduser -S nestjs -G nodejs && mkdir -p "$OPERATION_LOG_RETRY_DIR" && chown nestjs:nodejs "$OPERATION_LOG_RETRY_DIR" && chmod 700 "$OPERATION_LOG_RETRY_DIR"
COPY --from=production-dependencies --chown=nestjs:nodejs /app/node_modules ./node_modules
COPY --from=build --chown=nestjs:nodejs /app/dist ./dist
COPY --from=build --chown=nestjs:nodejs /app/package.json ./package.json
USER nestjs
EXPOSE 4000
CMD ["node", "dist/main.js"]
