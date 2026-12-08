FROM node:24-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-alpine
# Upgrade the base packages first, so a fix published after the base image was built (zlib, CVE-2026-4738) is in.
RUN apk upgrade --no-cache && apk add --no-cache python3
# Bob needs Node 24 or later. The version is pinned; the install script is the one IBM's own command allows.
RUN npm install --registry=https://registry.npmjs.org/ --allow-scripts=@officecli/officecli -g @ibm/bob@2.0.8
ENV NODE_ENV=production \
    PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
# server/dist reads package.json at start, so the runtime image must hold it.
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/server/dist ./server/dist
COPY --from=builder --chown=node:node /app/audit ./audit
# The curated corpus (hand-reviewed JSON) is read at start.
COPY --from=builder --chown=node:node /app/corpus ./corpus
COPY --from=builder --chown=node:node /app/package.json /app/package-lock.json ./
RUN rm -rf audit/tests && npm ci --omit=dev && npm cache clean --force && chown -R node:node /app
EXPOSE 8080
USER node
CMD ["node", "server/dist/index.js"]
