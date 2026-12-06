# Node 26 is the active LTS (since October 2026, supported to April 2029); 24
# stays in maintenance until April 2028.
#
# SQLite is built into Node (from 24.19), so this carries no native module —
# nothing to compile, and no toolchain in any stage.
#
# Pinned to the patch release rather than 26-alpine: the image is only rebuilt
# on a tag, so the pin says which Node a release ships, and it lets Dependabot
# propose security patches as pull requests.
#
# Also pinned by digest: Docker rebuilds node:26.14.0-alpine (and alpine:3.25)
# under the same tag whenever Alpine moves, so the tag alone does not say what
# a build pulls. Dependabot bumps the digest as a pull request like any other.
FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS build

WORKDIR /app
# Node 25 stopped bundling corepack, so it comes from npm, pinned. It is still
# what installs pnpm: it checks the download against the sha512 recorded in
# package.json "packageManager".
RUN npm install -g corepack@0.36.0 && corepack enable

# pnpm-workspace.yaml carries the overrides and build policy from pnpm 11 on;
# without it the lockfile's recorded config does not match and a frozen
# install refuses to proceed.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build


FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS deps

WORKDIR /app
RUN npm install -g corepack@0.36.0 && corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod


# Bare Alpine plus the node binary, rather than the official node image.
# That image also carries npm (and here corepack) which nothing runs in
# production, and deleting them in a later layer would not shrink anything —
# they would still sit in the parent layer.
FROM alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc

LABEL org.opencontainers.image.title="share-stories" \
      org.opencontainers.image.description="Reposts Telegram stories to Instagram" \
      org.opencontainers.image.source="https://github.com/Pepebits/share-stories" \
      org.opencontainers.image.licenses="MIT"

# The base tag lags the package repository, so a CVE fixed in openssl can
# still ship in a fresh pull of the tag until this catches it up.
# libstdc++ and libatomic are what the node binary links against (libatomic
# from Node 26 on, on x86_64).
RUN apk upgrade --no-cache \
 && apk add --no-cache libstdc++ libatomic \
 && addgroup -g 1000 node \
 && adduser -u 1000 -G node -s /bin/sh -D node

# Taken from the build stage, so the Node that ships is the one pinned above.
# The final stage's Alpine release must match the one node:*-alpine is built
# on (3.25 for 26.14.0), or the binary meets a musl and libstdc++ it was not
# linked against.
COPY --from=build /usr/local/bin/node /usr/local/bin/node

WORKDIR /app
ENV NODE_ENV=production

# --chown here rather than a later RUN chown: that would copy every file into
# a second layer, doubling the weight of node_modules.
COPY --from=deps  --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./

# Holds the Telegram session, the rotating Instagram token and the dedupe
# database. Mount it: losing it means re-authenticating by hand.
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]

USER node

# Reachable by whatever fronts this with TLS. Never publish it straight to the
# internet: it serves story media at unauthenticated URLs.
EXPOSE 8080

# Liveness only — it reports nothing about what is hosted.
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
  CMD wget --spider -q "http://127.0.0.1:${MEDIA_SERVER_PORT:-8080}/health" || exit 1

CMD ["node", "dist/index.js"]
