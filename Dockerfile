# syntax=docker/dockerfile:1

# ---- Dependencies stage: install production dependencies only ----
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- Runtime stage ----
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
# Default configuration; mount your own at /app/config to override (see docker-compose.yml)
COPY config ./config

# Run as the unprivileged node user (ships with the base image)
USER node

# Default port matches the port in config/endpoints.yml.
# Override with the PORT environment variable if you change it.
EXPOSE 9000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-9000}/health" > /dev/null 2>&1 || exit 1

CMD ["node", "src/index.js"]
