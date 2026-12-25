# 곁 서버 이미지. 화면 묶음을 먼저 만들고, 실행에 필요한 것만 담는다.
#   docker compose up -d --build
FROM node:20-bookworm-slim AS build
WORKDIR /app
# better-sqlite3 는 대부분 미리 만든 바이너리를 받지만, 없을 때 직접 만들 도구를 둔다
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:20-bookworm-slim
ENV NODE_ENV=production PORT=3000 HTTPS_PORT=0 DATA_DIR=/data KEY_DIR=/keys TRUST_PROXY=1
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/client/dist ./client/dist
COPY --from=build /app/server ./server
COPY --from=build /app/shared ./shared
COPY --from=build /app/package.json /app/tsconfig.json ./
RUN mkdir -p /data /keys && chown node:node /data /keys && chmod 700 /data /keys
USER node
VOLUME /data /keys
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# 주 프로세스가 SIGTERM 을 받아 작업 프로세스를 차례로 끝낸다
CMD ["node", "--import", "tsx", "server/index.ts"]
