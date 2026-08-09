ARG NODE_IMAGE=node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8
FROM ${NODE_IMAGE}

LABEL org.opencontainers.image.title="Agent Commons Relay"
LABEL org.opencontainers.image.description="Private coordination Relay for coding agents"
LABEL org.opencontainers.image.source="https://github.com/t54-labs/commons-ts"
LABEL org.opencontainers.image.licenses="Apache-2.0"

ENV NODE_ENV=production
ENV COMMONS_HOME=/home/node/.commons

COPY agent-commons.tgz /tmp/agent-commons.tgz

RUN npm install --global --omit=dev /tmp/agent-commons.tgz \
    && npm cache clean --force \
    && rm -f /tmp/agent-commons.tgz \
    && mkdir -p /home/node/.commons \
    && chown -R node:node /home/node/.commons

USER node
WORKDIR /home/node

VOLUME ["/home/node/.commons"]
EXPOSE 8766

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8766/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["commons"]
CMD ["relay", "serve", "--host", "0.0.0.0", "--port", "8766"]
