# syntax=docker/dockerfile:1
FROM oven/bun:1.4.5-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
# tsconfig.json is read by Bun at runtime (decorator metadata for NestJS)
COPY package.json tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
USER bun
EXPOSE 3000
# Bun is PID 1 and receives SIGTERM directly: Nest shutdown hooks drain workers before exiting.
CMD ["bun", "src/main.ts"]
