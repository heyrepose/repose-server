# =============================================================================
# repose-server — NestJS 10  (pnpm 9 · Node 20 LTS)
# =============================================================================
# Build stages
#   base     – Node 20 Alpine + pnpm, shared by all stages
#   deps     – install ALL deps once; reused by dev & builder
#   dev      – hot-reload target (source bind-mounted at runtime)
#   builder  – compile TypeScript + generate Prisma client
#   prod     – minimal runtime image; no build toolchain
#
# Usage
#   Dev   : docker compose up api          (target=dev, default in compose)
#   Prod  : docker build --target prod -t repose-api .
# =============================================================================

ARG NODE_VERSION=20-alpine

# ── Base: Node + pnpm ─────────────────────────────────────────────────────────
FROM node:${NODE_VERSION} AS base

# Install dumb-init for proper signal handling and openssl for Prisma engine detection
RUN apk add --no-cache dumb-init openssl

# Enable corepack and pin pnpm version
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate

WORKDIR /app

# ── Deps: install everything once ─────────────────────────────────────────────
FROM base AS deps

# Copy manifests only — Docker caches this layer until lockfile changes
COPY package.json pnpm-lock.yaml ./
COPY prisma/schema.prisma ./prisma/

# Install all deps (dev + prod) in one pass for maximum layer reuse
RUN pnpm install --frozen-lockfile

# Pre-generate Prisma client (also regenerated at build time for prod)
RUN pnpm prisma generate

# ── Dev: hot-reload (source mounted by docker-compose) ───────────────────────
FROM deps AS dev

ENV NODE_ENV=development
EXPOSE 4000

# Run as non-root
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
RUN chown -R appuser:appgroup /app
USER appuser

ENTRYPOINT ["dumb-init", "--"]
CMD ["pnpm", "dev"]

# ── Builder: compile TypeScript ───────────────────────────────────────────────
FROM deps AS builder

# Copy full source (node_modules already in layer from deps)
COPY . .

# Regenerate Prisma client (schema might have changed) then compile
RUN pnpm prisma generate && pnpm build

# ── Prod: lean runtime — no devDeps, no build toolchain ──────────────────────
FROM node:${NODE_VERSION} AS prod

RUN apk add --no-cache dumb-init openssl
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4000

# Non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Copy only what's needed to run
COPY --from=builder --chown=appuser:appgroup /app/dist          ./dist
COPY --from=builder --chown=appuser:appgroup /app/node_modules  ./node_modules
COPY --from=builder --chown=appuser:appgroup /app/prisma        ./prisma
COPY --chown=appuser:appgroup package.json ./

USER appuser
EXPOSE 4000

# dumb-init handles signals; pnpm start:migrate = prisma migrate deploy + node dist/main.js
ENTRYPOINT ["dumb-init", "--"]
CMD ["pnpm", "start:migrate"]
