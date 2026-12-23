FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS base
WORKDIR /app
ENV STEED_ARCHIVE_ONLY=1 STEED_HOSTED=1 NEXT_TELEMETRY_DISABLED=1

FROM base AS build
COPY . .
RUN test "$(bun --version)" = "$(cat .bun-version)" \
    && bun install --frozen-lockfile --ignore-scripts --linker isolated
RUN bun --no-install infra/archive/stage.ts && cd apps/web && bun run build

FROM base AS web
COPY --from=build /app/apps/web/.next/standalone/ ./
COPY --from=build /app/apps/web/.next/static/ ./apps/web/.next/static/
COPY --from=build /app/apps/web/public/ ./apps/web/public/
COPY --from=build /app/web.sh ./web.sh
USER bun
EXPOSE 80
ENTRYPOINT ["/bin/sh", "web.sh"]
