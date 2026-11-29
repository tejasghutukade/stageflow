# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:22-bookworm-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c

FROM ${NODE_IMAGE} AS build
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
COPY ui/package.json ./ui/
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY ui ./ui
COPY scripts ./scripts
COPY skills ./skills
COPY builtin-skills ./builtin-skills
# Starters are copied into a new workspace once a provider is connected. From examples/ the image keeps
# only the eval samples and the readiness triggers that docker-compose.yml registers.
COPY starters ./starters
COPY examples ./examples
COPY README.md LICENSE ./
RUN npm run build \
  && npm run ui:build \
  && npm prune --omit=dev \
  && npm cache clean --force

FROM docker:29-cli@sha256:2a146f3eb1ee1015c482756624bbff3a94a1b0531cad6fca03be55943373cf95 AS dockercli

FROM ${NODE_IMAGE} AS runtime
ARG STAGEFLOW_BUILD_SHA=unknown
RUN apt-get update \
  && apt-get install -y --no-install-recommends git bash tini ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10001 stageflow \
  && useradd --uid 10001 --gid 10001 --home-dir /data --create-home --shell /usr/sbin/nologin stageflow \
  && mkdir -p /data/tmp /tmp/stageflow /etc/stageflow /opt/stageflow \
  && chown stageflow:stageflow /data /data/tmp /tmp/stageflow

ARG PROMPTFOO_VERSION=0.124.0
USER stageflow:stageflow
RUN mkdir -p /data/eval-engine/${PROMPTFOO_VERSION} \
  && cd /data/eval-engine/${PROMPTFOO_VERSION} \
  && printf '{"name":"stageflow-eval-engine","private":true}\n' > package.json \
  && npm install --no-audit --no-fund promptfoo@${PROMPTFOO_VERSION} \
  && node -e 'require("fs").writeFileSync(".stageflow-installed", JSON.stringify({version: process.argv[1], node: process.versions.node, installedAt: new Date().toISOString(), integrity: null}) + "\n")' ${PROMPTFOO_VERSION} \
  && npm cache clean --force
USER root

WORKDIR /opt/stageflow
COPY --from=build --chown=stageflow:stageflow /src/package.json /src/package-lock.json ./
COPY --from=build --chown=stageflow:stageflow /src/node_modules ./node_modules
COPY --from=build --chown=stageflow:stageflow /src/dist ./dist
COPY --from=build --chown=stageflow:stageflow /src/skills ./skills
COPY --from=build --chown=stageflow:stageflow /src/builtin-skills ./builtin-skills
COPY --from=build --chown=stageflow:stageflow /src/examples/triggers-readiness ./catalog/triggers-readiness
COPY --from=build --chown=stageflow:stageflow /src/examples/evals ./examples/evals
COPY --from=build --chown=stageflow:stageflow /src/starters ./starters
COPY --from=build --chown=stageflow:stageflow /src/README.md /src/LICENSE ./
COPY --from=build /src/scripts/generate-toolchain-manifest.mjs ./scripts/generate-toolchain-manifest.mjs
RUN node ./scripts/generate-toolchain-manifest.mjs /etc/stageflow/toolchain.json \
  && rm -rf ./scripts \
  && ln -sf /opt/stageflow/dist/cli.js /usr/local/bin/sf \
  && ln -sf /opt/stageflow/dist/cli.js /usr/local/bin/stageflow \
  && chmod 755 /opt/stageflow/dist/cli.js
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY docker/stageflow-entry.sh /usr/local/bin/stageflow-entry.sh
RUN chmod 755 /usr/local/bin/docker /usr/local/bin/stageflow-entry.sh

ENV STAGEFLOW_HOME=/data \
  STAGEFLOW_CREDENTIAL_HOME=/data \
  STAGEFLOW_BIND=0.0.0.0 \
  STAGEFLOW_INSTALL_METHOD=docker \
  STAGEFLOW_NO_AUTOSTART=1 \
  STAGEFLOW_NO_OPEN=1 \
  TMPDIR=/tmp/stageflow \
  SQLITE_TMPDIR=/data/tmp \
  STAGEFLOW_BUILD_SHA=${STAGEFLOW_BUILD_SHA} \
  NODE_ENV=production

VOLUME ["/data"]
EXPOSE 3847

USER stageflow:stageflow

HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3847/livez || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/stageflow-entry.sh"]
CMD ["sf", "mcp"]
