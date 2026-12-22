# One image: the Bun + Hono server serving the compiled React dashboard.

FROM node:26-alpine AS frontend
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM oven/bun:1.4-slim AS app
ENV NODE_ENV=production
WORKDIR /app
COPY server/package.json server/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY server/src ./src
COPY server/drizzle ./drizzle
COPY --from=frontend /src/server/static ./static
USER bun
EXPOSE 8000
# Migrations run before the server starts; a failed migration stops the deploy.
CMD ["sh", "-c", "bun src/migrate.ts && exec bun src/index.ts"]
