# 本文件构建网址收藏夹的生产容器镜像，使用 Node.js 运行 Express 和 SQLite 应用。

FROM node:20-bookworm-slim

WORKDIR /app

# 先安装依赖以复用 Docker 构建缓存，better-sqlite3 会优先使用对应版本的预编译包。
COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public

RUN mkdir -p /app/data

ENV NODE_ENV=development \
    PORT=3000 \
    DB_PATH=/app/data/app.sqlite \
    SESSION_DB_PATH=/app/data/sessions.sqlite

EXPOSE 3000

# 使用应用自身的健康接口，避免依赖额外的 curl/wget 包。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then((response) => { if (!response.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
