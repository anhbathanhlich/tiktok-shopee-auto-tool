FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY . .

RUN mkdir -p /data/uploads /data/music-library
ENV DATA_DIR=/data

EXPOSE 3000
CMD ["node", "server.js"]
