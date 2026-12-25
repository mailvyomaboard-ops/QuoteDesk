FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DB_FILE=/data/quotedesk.sqlite

WORKDIR /app

# Install production dependencies deterministically using lockfile.
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy only runtime files.
COPY server ./server
COPY public ./public
COPY supabase ./supabase

# Prepare persistent data directory owned by non-root node user.
RUN mkdir -p /data && chown -R node:node /data /app

USER node

EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.js"]
