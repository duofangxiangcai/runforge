# Build context is `frontend/` (docker build -f frontend/Dockerfile frontend/).
# syntax=docker/dockerfile:1

# ---- build -----------------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# Vite has no runtime env — VITE_* vars are baked into the bundle at build time, so anything other
# than the .env.example defaults must be passed as --build-arg (never a secret; see .env.example).
ARG VITE_PROVIDER_MODE=real
ENV VITE_PROVIDER_MODE=${VITE_PROVIDER_MODE}
RUN npm run build

# ---- runtime -----------------------------------------------------------------
# nginx-unprivileged already runs as a non-root user (uid 101) and listens on 8080 by default, so no
# extra USER/permission juggling is needed to satisfy the non-root requirement.
FROM nginxinc/nginx-unprivileged:1.31.4-alpine AS runtime

USER root
# The image's stock entrypoint asks the package index whether default.conf is still the shipped one.
# That lookup is pointless here (we provide our own default.conf below) and can hang without network
# access, so remove it to keep startup offline and deterministic.
RUN apk upgrade --no-cache \
  && rm -f /docker-entrypoint.d/10-listen-on-ipv6-by-default.sh
USER 101

COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1

CMD ["nginx", "-g", "daemon off;"]
