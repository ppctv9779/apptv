FROM node:22-bookworm-slim
ARG MEDIAMTX_VERSION=v1.23.0
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
 && curl -fsSL https://github.com/bluenviron/mediamtx/releases/download/${MEDIAMTX_VERSION}/mediamtx_${MEDIAMTX_VERSION}_linux_amd64.tar.gz \
    | tar xz -C /usr/local/bin mediamtx \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
ENV DATA_DIR=/data
EXPOSE 8080 1935
CMD ["node", "server.js"]
