# Small, production Node image for Cloud Run.
FROM node:20-slim

ENV NODE_ENV=production
WORKDIR /app

# Install only production deps first for better layer caching.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js ./
# The userscript is served by the proxy so Tampermonkey can install/auto-update from it.
COPY proofly.user.js ./

# Cloud Run sets PORT (default 8080); the app reads it.
EXPOSE 8080
CMD ["node", "server.js"]
