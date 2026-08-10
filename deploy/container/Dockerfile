ARG NODE_IMAGE=node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8
FROM ${NODE_IMAGE}

ARG COMMONS_SOURCE_URL="__COMMONS_SOURCE_URL__"
ARG COMMONS_SOURCE_REVISION="__COMMONS_SOURCE_REVISION__"
ARG COMMONS_PACKAGE_VERSION="__COMMONS_PACKAGE_VERSION__"

LABEL org.opencontainers.image.title="Agent Commons Relay"
LABEL org.opencontainers.image.description="Private coordination Relay for coding agents"
LABEL org.opencontainers.image.source="${COMMONS_SOURCE_URL}"
LABEL org.opencontainers.image.revision="${COMMONS_SOURCE_REVISION}"
LABEL org.opencontainers.image.version="${COMMONS_PACKAGE_VERSION}"
LABEL org.opencontainers.image.licenses="Apache-2.0"

ENV NODE_ENV=production
ENV COMMONS_HOME=/data
ENV COMMONS_RELAY_DB=/data/relay/relay.db
ENV COMMONS_BACKUP_MANIFEST=/data/backups/relay.db
ENV COMMONS_PACKAGE_ROOT=/opt/commons/install/node_modules/agent-commons

COPY agent-commons.tgz relay-package.json relay-package-lock.json /opt/commons/context/
COPY RELEASE-CANDIDATE.json CONSOLE-ARTIFACT.json artifact-manifest.json /opt/commons/context/
COPY verify-build-context.mjs relay.Dockerfile relay-entrypoint.sh sqlite-maintenance.mjs /opt/commons/context/

RUN cd /opt/commons/context \
    && node verify-build-context.mjs relay "${COMMONS_SOURCE_REVISION}" "${COMMONS_PACKAGE_VERSION}" "${COMMONS_SOURCE_URL}" \
    && mkdir -p /opt/commons/install /opt/commons/provenance /data \
    && mv agent-commons.tgz /opt/commons/install/agent-commons.tgz \
    && mv relay-package.json /opt/commons/install/package.json \
    && mv relay-package-lock.json /opt/commons/install/package-lock.json \
    && mv relay-entrypoint.sh /usr/local/bin/commons-relay-entrypoint \
    && mv sqlite-maintenance.mjs /opt/commons/sqlite-maintenance.mjs \
    && mv RELEASE-CANDIDATE.json CONSOLE-ARTIFACT.json artifact-manifest.json verify-build-context.mjs /opt/commons/provenance/ \
    && cd /opt/commons/install \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && ln -s /opt/commons/install/node_modules/.bin/commons /usr/local/bin/commons \
    && ln -s /opt/commons/install/node_modules/.bin/commonsd /usr/local/bin/commonsd \
    && npm cache clean --force \
    && chmod 0555 /usr/local/bin/commons-relay-entrypoint \
    && chmod 0444 /opt/commons/sqlite-maintenance.mjs \
    && chmod -R a-w,go+rX /opt/commons/install /opt/commons/provenance \
    && rm -rf /opt/commons/context \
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
