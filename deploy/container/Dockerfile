ARG NODE_IMAGE=node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8
FROM ${NODE_IMAGE}

LABEL org.opencontainers.image.title="Agent Commons Relay"
LABEL org.opencontainers.image.description="Private coordination Relay for coding agents"
LABEL org.opencontainers.image.source="https://github.com/t54-labs/commons-ts"
LABEL org.opencontainers.image.licenses="Apache-2.0"

ENV NODE_ENV=production
ENV COMMONS_HOME=/data
ENV COMMONS_RELAY_DB=/data/relay/relay.db
ENV COMMONS_BACKUP_MANIFEST=/data/backups/relay.db

COPY agent-commons.tgz /tmp/agent-commons.tgz
COPY relay-entrypoint.sh /usr/local/bin/commons-relay-entrypoint
COPY sqlite-maintenance.mjs /opt/commons/sqlite-maintenance.mjs

RUN npm install --global --omit=dev /tmp/agent-commons.tgz \
    && npm cache clean --force \
    && rm -f /tmp/agent-commons.tgz \
    && chmod 0555 /usr/local/bin/commons-relay-entrypoint \
    && chmod 0444 /opt/commons/sqlite-maintenance.mjs \
    && mkdir -p /data /opt/commons \
    && chown node:node /data

USER node
WORKDIR /data

VOLUME ["/data"]
EXPOSE 8766
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8766/ready').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["commons-relay-entrypoint"]
CMD ["relay", "serve", "--host", "0.0.0.0", "--port", "8766", "--db", "/data/relay/relay.db"]
