# Multi-stage production image for VPSAgent v2 (Control API + Remote MCP + 4-Tab Dashboard)
# Zero Docker socket exposure — talks exclusively to the host Runtime Bridge via Unix socket.

FROM node:24-alpine AS builder
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml tsconfig.base.json pnpm-lock.yaml ./
COPY packages/shared/package.json packages/shared/tsconfig.json packages/shared/
COPY apps/api/package.json apps/api/tsconfig.json apps/api/
COPY apps/web/package.json apps/web/tsconfig.json apps/web/vite.config.ts apps/web/index.html apps/web/

RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile

COPY packages/shared/src packages/shared/src
COPY apps/api/src apps/api/src
COPY apps/web/public apps/web/public
COPY apps/web/src apps/web/src

RUN pnpm --filter @vpsagent/shared build \
  && pnpm --parallel --filter @vpsagent/api --filter @vpsagent/web build \
  && find /app/packages/shared/dist /app/apps/api/dist -type f \( -name '*.map' -o -name '*.d.ts' \) -delete

FROM node:24-alpine AS prod-deps
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/

RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm --filter @vpsagent/api... install --prod --frozen-lockfile --ignore-scripts \
  && find /app -path '*/node_modules/*' -type f \( -name '*.md' -o -name '*.d.ts' -o -name '*.map' \) -delete

FROM node:24-alpine AS runtime
WORKDIR /srv/vpsagent
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=128"

RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
  /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

COPY --from=prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=prod-deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=prod-deps /app/apps/api/package.json ./apps/api/package.json
COPY --from=prod-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/web/dist ./apps/web/dist

USER node
WORKDIR /srv/vpsagent/apps/api
EXPOSE 3001
CMD ["node", "dist/index.js"]
