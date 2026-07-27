FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json server.mjs planner.mjs ./

ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.mjs"]
