FROM node:22-bookworm-slim AS build
WORKDIR /app

# Build tools for native better-sqlite3; skip Chromium/Electron binaries on cloud
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
ENV PUPPETEER_SKIP_DOWNLOAD=true
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

COPY package.json package-lock.json .npmrc ./
COPY web/package.json web/package-lock.json web/.npmrc ./web/
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
RUN npm --prefix web run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV CLOUD_MODE=1
ENV HOST=0.0.0.0
ENV PORT=4310
ENV HOUSEHOLD_WEB_DIST=/app/web/dist
ENV HOUSEHOLD_HOME=/data
ENV BANK_DB=/data/bank.db

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src
COPY --from=build /app/web/dist ./web/dist

RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 4310

CMD ["npx", "tsx", "src/server/index.ts"]
