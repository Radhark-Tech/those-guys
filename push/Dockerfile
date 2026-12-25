# The push gateway. Build from the repo root: docker build -f push/Dockerfile .
FROM oven/bun:1.3-slim
WORKDIR /app
COPY shared/phone.ts shared/phone.ts
COPY push/*.ts push/
ENV PORT=8080
EXPOSE 8080
USER bun
CMD ["bun", "push/main.ts"]
