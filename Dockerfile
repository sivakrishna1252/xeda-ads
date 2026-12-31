# Node image for Jenkins deploy (host 6042 -> container 6042).
FROM node:22-alpine
WORKDIR /app
# .npmrc copied with the lockfile so npm ci matches local installs.
COPY package.json package-lock.json .npmrc* ./
ENV HUSKY=0
RUN npm ci --omit=dev --ignore-scripts
COPY server.js ./
COPY public ./public
ENV NODE_ENV=production \
    PORT=6042 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    TZ=Asia/Kolkata
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 6042
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:6042/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
