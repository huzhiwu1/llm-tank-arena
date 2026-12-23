FROM node:24-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src
COPY web ./web
COPY agents ./agents
COPY docs ./docs

EXPOSE 3000
ENV NODE_ENV=production PORT=3000

CMD ["node", "src/server/index.ts"]
