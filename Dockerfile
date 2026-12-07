# Proofly proxy - Cloud Run image.
# Pin the base image to a digest before production: replace the tag below with
#   node:22.11.0-bookworm-slim@sha256:<digest>   (docker buildx imagetools inspect node:22.11.0-bookworm-slim)
FROM node:26.14.0-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# Reproducible install from the committed lockfile; no dev deps, no install scripts.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

COPY server.js proofly.user.js clients.json ./

# Never run as root.
USER node
EXPOSE 8080
CMD ["node", "server.js"]
