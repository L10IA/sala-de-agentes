FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir /app/data && chown node:node /app/data && chmod 700 /app/data
COPY src ./src
COPY web ./web
ENV NODE_ENV=production SALA_MODE=live SALA_PANEL_HOST=0.0.0.0 SALA_MCP_HOST=0.0.0.0 SALA_DATA_DIR=/app/data
USER node
EXPOSE 8787 8788
CMD ["node", "src/main.js"]
