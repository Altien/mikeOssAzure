# Multi-stage build that produces a single image containing the backend
# Express app AND the static-exported Next.js frontend served from the
# same process. Replaces the previous backend-only Dockerfile.
#
# Build stages:
#   1. frontend-builder — runs `pnpm run build` against frontend/, which
#      emits a static export to /app/frontend/out (config: output: 'export').
#   2. backend-builder  — compiles the TypeScript backend to /app/dist.
#   3. runtime          — production-deps-only Node image with the
#      compiled backend + frontend output + migration SQL files. Express
#      serves the static frontend alongside its API routes.
#
# Build context is the repo root (not backend/) so we can COPY both
# subdirectories into the appropriate stage.
#
# Package manager is pnpm — pinned per-package via the `packageManager`
# field in package.json and activated via `corepack enable`. The
# `pnpm-workspace.yaml` files carry the `allowBuilds` allowlist that
# gates which dependencies may run install scripts; this is the
# supply-chain hardening mechanism that replaces `npm ci --ignore-scripts`.

# ── Frontend build ───────────────────────────────────────────────────────────
FROM node:22-trixie-slim AS frontend-builder
# The stage mirrors the repository layout (/app/frontend beside
# /app/packages): next.config.ts sets the Turbopack root to the parent of
# frontend/ so the @mike/ui and @mike/client packages resolve (sync-log:
# a1c87117).
WORKDIR /app/frontend
RUN corepack enable

# NEXT_PUBLIC_API_BASE_URL is the only build-arg the frontend bundle
# needs to know at compile time, because Next.js inlines NEXT_PUBLIC_*
# values into the JS bundle (output: 'export' has no Node runtime to
# read env at request time).
#
# Default empty = same-origin: the bundled-deploy serves the frontend
# from the same Express process that exposes the API, so client-side
# fetches use relative URLs. Override with --build-arg if frontend
# and backend live on different origins.
#
# All other runtime config (authProvider, Entra IDs, etc.) is now
# served by the backend's GET /config and resolved in the browser at
# startup — see frontend/src/contexts/ConfigContext.tsx.  The image
# is therefore tenant-portable; rebuilding per customer is no longer
# required.
ARG NEXT_PUBLIC_API_BASE_URL=
ENV NEXT_PUBLIC_API_BASE_URL=${NEXT_PUBLIC_API_BASE_URL}

COPY frontend/package.json frontend/pnpm-lock.yaml frontend/.npmrc frontend/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY frontend/. ./
# tsconfig maps @mike/contracts (declarations only), @mike/ui and
# @mike/client to ../packages/*.
COPY packages/contracts /app/packages/contracts
COPY packages/ui /app/packages/ui
COPY packages/client /app/packages/client
# Sentry source-map upload for the web bundle (sync-log: 3bcac35a). Off by
# default; deploy.ps1 / scripts/release-images.sh set SENTRY_UPLOAD_ENABLED=1
# and pass the token (Key Vault first, SENTRY_AUTH_TOKEN env fallback) with
# `az acr build --secret-build-arg`, which ACR masks in its logs. Upstream
# mounts it as a BuildKit secret; az acr build has no secret mounts. The token
# is used only in this stage: the runtime stage copies /app/frontend/out, not the
# stage's environment, and the maps are deleted after upload.
ARG MIKE_VERSION=
ARG GIT_SHA=
ARG SENTRY_ORG=
ARG SENTRY_PROJECT=
ARG SENTRY_UPLOAD_ENABLED=0
ARG SENTRY_AUTH_TOKEN=
RUN case "$SENTRY_UPLOAD_ENABLED" in \
      0) unset SENTRY_AUTH_TOKEN; pnpm run build ;; \
      1) if [ -z "$SENTRY_AUTH_TOKEN" ] || [ -z "$SENTRY_ORG" ] || [ -z "$SENTRY_PROJECT" ]; then \
           echo "Sentry upload requires SENTRY_AUTH_TOKEN, SENTRY_ORG and SENTRY_PROJECT" >&2; exit 1; \
         fi; \
         pnpm run build && node scripts/upload-sourcemaps.mjs ;; \
      *) echo "SENTRY_UPLOAD_ENABLED must be 0 or 1" >&2; exit 1 ;; \
    esac
# Result: /app/frontend/out — static HTML, JS, CSS, fonts.

# ── Backend build ────────────────────────────────────────────────────────────
FROM node:22-trixie-slim AS backend-builder
WORKDIR /app
RUN corepack enable

COPY backend/package.json backend/pnpm-lock.yaml backend/.npmrc backend/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY backend/tsconfig.json ./
COPY backend/src ./src
COPY packages/contracts /packages/contracts
# Release identity stamp (upstream 4cb9ff70): `pnpm run build` runs
# packages/client/src/releaseName.cjs to write dist/build-identity.json,
# reading /VERSION and the MIKE_VERSION/GIT_SHA build arguments.
COPY VERSION /VERSION
COPY packages/client/src/releaseName.cjs /packages/client/src/releaseName.cjs
ARG MIKE_VERSION=
ARG GIT_SHA=

RUN pnpm run build
# Result: /app/dist — compiled JS.

# ── Runtime ──────────────────────────────────────────────────────────────────
FROM node:22-trixie-slim AS document-guard
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev
COPY backend/scripts/no-network.c /tmp/no-network.c
RUN gcc -static -Os -Wall -Werror /tmp/no-network.c -lseccomp -o /mike-no-network

FROM node:22-trixie-slim AS runtime
RUN corepack enable
# Keep npm's bundled `tar` above the patched floor used by the migration job's
# `npm run migrate` entrypoint (CVE-2026-59873). The floor moved to 7.5.19;
# npm@12.0.1 shipped 7.5.15, npm@12.0.2 depends on ^7.5.19.
RUN npm install --global npm@12.0.2

# LibreOffice runs in a chroot containing only image system files. Hard-link
# those files in the same layer that installs them. Per-conversion scratch
# directories live in the jail's sticky, non-listable /tmp.
RUN apt-get update && apt-get install -y --no-install-recommends libreoffice libnss3 util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /opt/mike-soffice-jail/usr /opt/mike-soffice-jail/dev /opt/mike-soffice-jail/tmp \
 && for entry in bin lib lib64 share; do \
      if [ -e "/usr/$entry" ]; then cp -al "/usr/$entry" "/opt/mike-soffice-jail/usr/$entry"; fi; \
    done \
 && for link in bin lib lib64; do \
      if [ -L "/$link" ]; then cp -a "/$link" "/opt/mike-soffice-jail/$link"; fi; \
    done \
 && cp -a /etc /opt/mike-soffice-jail/etc \
 && chmod 1733 /opt/mike-soffice-jail/tmp

# Some builders lack CAP_MKNOD. The backend checks the genuine character
# devices at startup and attempts to create any missing device before entering
# the jail. A configured jail with unusable devices rejects conversions.
RUN (mknod -m 666 /opt/mike-soffice-jail/dev/null c 1 3 \
     && mknod -m 444 /opt/mike-soffice-jail/dev/urandom c 1 9) \
 || echo 'LibreOffice jail devices not created in this build; the backend will initialize them'

# The parser and jailed conversions drop the backend's root user.
RUN groupadd --system --gid 10001 mike-parser \
 && useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin mike-parser
COPY --from=document-guard /mike-no-network /usr/local/bin/mike-no-network
ENV EXTRACTION_USER_ID=10001 SOFFICE_JAIL_DIR=/opt/mike-soffice-jail MIKE_REQUIRE_CONVERSION_JAIL=1

WORKDIR /app

COPY backend/package.json backend/pnpm-lock.yaml backend/.npmrc backend/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod \
 && corepack disable \
 && rm -rf /usr/local/lib/node_modules/corepack \
 && rm -rf /root/.cache/node/corepack

COPY --from=backend-builder /app/dist ./dist
# Frontend static output is served from /app/public via express.static.
COPY --from=frontend-builder /app/frontend/out ./public
# Migration files travel with the image so the migrate job uses the same artifact.
COPY backend/migrations ./migrations
# User-facing help guides, served by GET /api/help/articles. Only docs/help
# ships — the rest of docs/ is written for contributors and operators.
COPY docs/help ./docs/help
# /install serves operator scripts from /app/scripts/install at request time
# (see GET /install/scripts/:name). Companion docs live alongside.
COPY scripts/install ./scripts/install

# Release identity (upstream 3bcac35a, relocated from its backend/Dockerfile):
# the product version (/VERSION) and the commit this image was built from.
# Sentry tags backend events, and /config hands the bundled web app,
# mike@<version>+<sha12> unless SENTRY_RELEASE is set; a build without them
# is mike@0.0.0. deploy.ps1 and scripts/release-images.sh pass both.
ARG MIKE_VERSION=
ARG GIT_SHA=
ENV MIKE_VERSION=$MIKE_VERSION GIT_SHA=$GIT_SHA

EXPOSE 8080
CMD ["node", "dist/index.js"]
