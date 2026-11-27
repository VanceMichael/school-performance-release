FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build
EXPOSE 8080 9090
# 默认启动主业务服务；协作方通道可用 npm run partners 单独启动。
CMD ["npm", "start"]
