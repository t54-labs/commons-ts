ARG NODE_IMAGE=node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8
FROM ${NODE_IMAGE}

LABEL org.opencontainers.image.title="Agent Commons Console"
LABEL org.opencontainers.image.description="Static Console and same-origin Relay proxy for Agent Commons"
LABEL org.opencontainers.image.source="https://github.com/t54-labs/commons-ts"
LABEL org.opencontainers.image.licenses="Apache-2.0"

ENV NODE_ENV=production
ENV COMMONS_CONSOLE_ROOT=/srv/console
ENV COMMONS_CONSOLE_HOST=0.0.0.0
ENV COMMONS_CONSOLE_PORT=8080
ENV COMMONS_RELAY_ORIGIN=http://relay:8766

COPY console-dist/ /srv/console/
COPY console-server.mjs /opt/commons/console-server.mjs

RUN test -f /srv/console/index.html \
    && chmod -R a-w,go+rX /srv/console \
    && chmod 0444 /opt/commons/console-server.mjs

USER node
WORKDIR /srv/console

EXPOSE 8080
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/readyz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "/opt/commons/console-server.mjs"]
