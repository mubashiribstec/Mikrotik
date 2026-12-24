# XploBox — Easy MikroTik Manager
FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY server-enhanced.js build.js xplobox-api-integrated.html ./
COPY lib ./lib
COPY languages ./languages
COPY assets/brand ./assets/brand
COPY assets/fonts ./assets/fonts
RUN node build.js && mkdir -p /data && chown node:node /data

# Notification settings live here (router passwords are never stored)
# Inside the container XploBox must listen on all interfaces; who can reach it is decided by
# the port mapping (docker-compose.yml publishes it on 127.0.0.1 only).
ENV PORT=4444 HOST=0.0.0.0 XPLOBOX_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 4444
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||4444)+'/api/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server-enhanced.js"]
