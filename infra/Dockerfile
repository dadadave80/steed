FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS base
WORKDIR /app
ENV STEED_HOSTED=1 NEXT_TELEMETRY_DISABLED=1

FROM base AS source
COPY . .
RUN test "$(bun --version)" = "$(cat .bun-version)" \
    && bun install --frozen-lockfile --linker isolated \
    && test -s packages/paid-service/node_modules/@stellar/mpp/dist/charge/client/index.js

RUN bun run proofs:build

FROM source AS web-build
RUN bun scripts/stage.ts && cd apps/web && bun run build
RUN bun infra/check-assets.ts

FROM base AS web
COPY --from=web-build /app/apps/web/.next/standalone/ ./
COPY --from=web-build /app/apps/web/.next/static/ ./apps/web/.next/static/
COPY --from=web-build /app/apps/web/public/ ./apps/web/public/
COPY --from=web-build /app/infra/web.sh ./infra/web.sh
USER bun
EXPOSE 8080
ENTRYPOINT ["/bin/sh", "infra/web.sh"]

FROM source AS runtime-build
RUN bun infra/runtime.ts && test -s .runtime/apps/runtime/src/testnet.ts

FROM base AS runtime
COPY --from=runtime-build /app/.runtime/ ./
ENV NODE_ENV=production
USER bun
RUN bun --no-install --eval 'await import("./apps/runtime/src/index.ts"); await import("./packages/paid-service/src/index.ts"); const { releaseKeys } = await import("./packages/engine/src/index.ts"); releaseKeys()'
EXPOSE 8080
ENTRYPOINT ["bun", "--no-install", "apps/runtime/src/testnet.ts"]

FROM runtime AS api
ENV STEED_SERVICE=api

FROM runtime AS worker
ENV STEED_SERVICE=worker
