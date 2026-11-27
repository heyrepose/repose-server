# ============================================================
# repose-server — NestJS 10  (pnpm · Node 20)
# ============================================================
# Stages
#   deps      – install production deps only (shared layer)
#   dev       – add devDeps + mount source for hot-reload
#   builder   – compile TypeScript, generate Prisma client
#   prod      – lean runtime image (node:20-alpine)
# ============================================================

ARG NODE_VERSION=20

# ── 1. Base ──────────────────────────────────────────────────
FROM node:${NODE_VERSION}-alpine AS base
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate
WORKDIR /app

# ── 2. Deps (production only) ─────────────────────────────────
FROM base AS deps
COPY package.json pnpm-lock.yaml ./
COPY prisma ./prisma/
RUN pnpm install --frozen-lockfile --prod
# Generate Prisma client so it's baked into the layer
RUN pnpm prisma generate

# ── 3. Dev (all deps + source mounted at runtime) ─────────────
FROM base AS dev
COPY package.json pnpm-lock.yaml ./
COPY prisma ./prisma/
RUN pnpm install --frozen-lockfile
# Generate Prisma client
RUN pnpm prisma generate
# Source will be bind-mounted; this just sets the entrypoint
EXPOSE 4000
CMD ["pnpm", "dev"]

# ── 4. Builder (compile TS) ───────────────────────────────────
FROM base AS builder
COPY package.json pnpm-lock.yaml ./
COPY prisma ./prisma/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm prisma generate && pnpm build

# ── 5. Prod ───────────────────────────────────────────────────
FROM node:${NODE_VERSION}-alpine AS prod
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate
WORKDIR /app
ENV NODE_ENV=production

# Copy compiled output + generated Prisma client
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma ./prisma
COPY package.json ./

EXPOSE 4000
# Runs `prisma migrate deploy` then starts the server
CMD ["pnpm", "start:migrate"]
