# syntax=docker/dockerfile:1

# Multi-stage build for Next.js + better-sqlite3

FROM node:24.22.1-trixie-slim@sha256:89c5244bc22a9bc3287d89ebc7e49b9cb5bb84cd40e6175ac3421d5a9f68b95a AS base
WORKDIR /app

FROM base AS deps
# No install scripts: hijacked npm releases run through them. better-sqlite3 13 ships its binary.
COPY package.json package-lock.json* ./
RUN npm ci --engine-strict --ignore-scripts

FROM deps AS production-deps
RUN npm prune --omit=dev && npm cache clean --force

FROM base AS builder

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build && rm -rf /app/.next/cache

FROM base AS runner

# Kamal refuses to boot an image that lacks its service label.
LABEL service="triad-tactics"

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Pick up Debian fixes between base-image rebuilds; npm is not needed at runtime.
RUN apt-get update \
  && apt-get upgrade -y \
  && rm -rf /var/lib/apt/lists/* \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
  && useradd -m -u 1001 nodejs \
  && install -d -o nodejs -g nodejs /app/database

COPY --from=production-deps --chown=nodejs:nodejs /app/package.json /app/package-lock.json ./
COPY --from=builder --chown=nodejs:nodejs /app/next.config.ts ./next.config.ts
COPY --from=builder --chown=nodejs:nodejs /app/scripts ./scripts
COPY --from=builder --chown=nodejs:nodejs /app/messages ./messages
COPY --from=builder --chown=nodejs:nodejs /app/content ./content
COPY --from=builder --chown=nodejs:nodejs /app/public ./public
COPY --from=builder --chown=nodejs:nodejs /app/.next ./.next
COPY --from=production-deps --chown=nodejs:nodejs /app/node_modules ./node_modules

USER nodejs
EXPOSE 3000

CMD ["sh", "-c", "node scripts/checkRequiredEnv.mjs && exec node node_modules/next/dist/bin/next start"]
