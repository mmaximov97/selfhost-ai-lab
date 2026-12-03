FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
COPY docs-site ./docs-site
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
# Named volumes copy ownership from the image on first use: without these dirs a fresh
# volume is root-owned and the node user can't open the SQLite database (SQLITE_CANTOPEN).
RUN mkdir -p /app/data /app/logs && chown node:node /app/data /app/logs
USER node
COPY --chown=node:node --from=build /app/dist ./dist
EXPOSE 8080
CMD ["node", "dist/main.js"]
