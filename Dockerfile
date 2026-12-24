# syntax=docker/dockerfile:1
#
# WhatTheBridge Gateway runtime image.
#
# Multi-stage build:
#   build      Node 22 Debian 13 slim: npm ci, typecheck, tsc.
#   prod-deps  production dependencies only (npm ci --omit=dev).
#   runtime    distroless Node 22 on Debian 13: no shell, no package
#              manager, no npm/npx/corepack. Only dist/, the production
#              node_modules and package.json are copied in.
#
# Both bases are pinned by index digest.

ARG BUILD_BASE=node:22-trixie-slim@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1
ARG RUNTIME_BASE=gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533

FROM ${BUILD_BASE} AS build

WORKDIR /app

COPY package.json package-lock.json ./

RUN npm ci

COPY tsconfig.json tsconfig.test.json ./
COPY src ./src
COPY tests ./tests
# For the tests of the set-up script and the Compose file of the
# single installation. Not copied into the runtime image.
COPY quickstart ./quickstart

# The tests are not run here: a build is for using the program.
# They run in development; the CI workflow of the repository is
# set to run them.
RUN npm run typecheck
RUN npm run build

FROM build AS prod-deps

RUN npm ci --omit=dev --ignore-scripts \
    && npm cache clean --force \
    && chmod -R a+rX,go-w /app/node_modules /app/dist /app/package.json

FROM ${RUNTIME_BASE} AS runtime

ARG GATEWAY_VERSION=0.8.0
ARG VCS_REF=unknown

LABEL org.opencontainers.image.title="whatthebridge-gateway" \
      org.opencontainers.image.version="${GATEWAY_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}"

WORKDIR /app

ENV NODE_ENV=production
# The distroless node binary lives in /nodejs/bin. Putting it on PATH
# keeps the existing exec-form healthcheck (CMD node -e "...") working.
ENV PATH=/nodejs/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

COPY --from=prod-deps /app/package.json ./package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/dist ./dist

USER 19080:19080

EXPOSE 18080

# The check asks the address the Gateway listens on (the settings
# WHATTHEBRIDGE_LISTEN_HOST and WHATTHEBRIDGE_LISTEN_PORT, or their defaults).
# Container liveness only: /livez answers while the process serves
# HTTP, independent of Keycloak, the registry or the bridges, so a
# dependency outage does not mark the container unhealthy. /readyz and
# /healthz are checked separately (deployment acceptance, monitoring).
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "const h=process.env.WHATTHEBRIDGE_LISTEN_HOST||'127.0.0.1',p=process.env.WHATTHEBRIDGE_LISTEN_PORT||'18080',a=h==='0.0.0.0'?'127.0.0.1':h==='::'?'[::1]':h.includes(':')?'['+h+']':h;fetch('http://'+a+':'+p+'/livez').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

# The base image's ENTRYPOINT is ["/nodejs/bin/node"]; node is PID 1 and
# handles SIGTERM itself (graceful shutdown in src/index.ts).
CMD ["dist/index.js"]
