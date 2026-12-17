FROM node:22-alpine

ENV NODE_ENV=production \
    DATA_DIR=/data

RUN apk add --no-cache chromium font-liberation

ENV CHROMIUM_PATH=/usr/bin/chromium

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

RUN mkdir -p /data


CMD ["node", "index.mjs"]
