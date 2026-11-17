# The Phone access relay and its page. Build from the repo root: docker build -f relay/Dockerfile .
FROM oven/bun:1.3 AS page
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build:mobile

FROM oven/bun:1.3-slim
WORKDIR /app
COPY shared/phone.ts shared/phone.ts
COPY relay relay
COPY --from=page /app/dist-mobile dist-mobile
ENV PORT=8787 MOBILE_DIR=/app/dist-mobile
EXPOSE 8787
USER bun
CMD ["bun", "relay/main.ts"]
