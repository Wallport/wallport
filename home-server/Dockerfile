# Debian 13 (trixie) is required: Relate's Linux library needs glibc 2.39+.
FROM node:22.23.5-trixie-slim

ENV NODE_ENV=production \
    WALLPORT_DATA=/data \
    WALLPORT_HOST=0.0.0.0 \
    WALLPORT_PORT=7411 \
    NPM_CONFIG_UPDATE_NOTIFIER=false

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
# Holds the Android display app when CI built one; otherwise just a README.
COPY downloads ./downloads
# The server runs as an unprivileged user and must be able to read everything it serves.
RUN chmod -R a+rX src public downloads

# State (registry.json, and the admin token when WALLPORT_TOKEN is not set).
RUN mkdir /data && chown node:node /data
VOLUME /data

USER node
EXPOSE 7411
# Run the server directly rather than through npm, so it receives SIGTERM.
CMD ["node_modules/.bin/tsx", "src/main.ts"]
