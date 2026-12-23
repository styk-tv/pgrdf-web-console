# The pgRDF console image: one Rust binary that serves the UI, /api and /mcp. Node is used to
# build the UI and is not in the final image.
#
#   docker build -t pgrdf-console --build-arg VERSION=0.5.5 --build-arg REVISION=$(git rev-parse HEAD) .
#
# Stages: web (Node: npm ci + vite build → web/dist) · build (Rust: the release binary, with
# web/dist built into it) · runtime (distroless: the binary alone, CA certificates, non-root).
#
# Settings are the environment variables listed in console/doors/example.env. The image sets
# HOST=0.0.0.0 and PORT=3303. A listener on 0.0.0.0 is refused unless one of these holds:
#   - logins are on: CONSOLE_AUTH=oauth, CONSOLE_AUTH_ISSUER and one of CONSOLE_AUTH_JWKS,
#     CONSOLE_AUTH_JWKS_FILE or CONSOLE_AUTH_JWKS_URL; or
#   - the door cannot write: PGRDF_POSTURE=read-only and CONSOLE_ALLOW_REMOTE=1.
# (On a Linux host, `--network host` with HOST=127.0.0.1 keeps the console on loopback.)
# The server answers only to loopback host names: reach it as http://localhost:3303, or list
# other names in CONSOLE_ALLOWED_HOSTS. Set CONSOLE_PUBLIC_URL to the address people use.
#
#   docker run --rm --read-only -p 127.0.0.1:3303:3303 \
#     -e PGRDF_HOST=db.example -e PGRDF_PORT=5432 -e PGRDF_DB=pgrdf \
#     -e PGRDF_INSTANCE=my-bench -e PGRDF_PASSWORD=change-me \
#     -e PGRDF_POSTURE=read-only -e CONSOLE_ALLOW_REMOTE=1 \
#     -e CONSOLE_PUBLIC_URL=http://localhost:3303 \
#     pgrdf-console
#
# Switching /mcp off and on from the page: with logins off only a caller on loopback may, and
# through the port mapping the console sees the bridge's gateway (e.g. 172.17.0.1) instead.
# Add -e CONSOLE_MCP_SWITCH_FROM=172.17.0.0/16 (the bridge's subnet, from `docker network
# inspect bridge`) to allow it; every container on that network may then switch it too.
#
# The root filesystem can be read-only (--read-only). Backups are written under $HOME/.cache:
# mount a volume there to keep them (-v pgrdf-console-cache:/home/nonroot/.cache).

# Every base is pinned by the digest of its multi-arch index, so both architectures of a
# release build from the same images (PROVENANCE.md, rule 4). Move a pin on purpose, in a commit.
ARG NODE_IMAGE=docker.io/library/node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ARG RUST_IMAGE=docker.io/library/rust:1.100-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d
ARG RUNTIME_IMAGE=gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f

# --- web: the UI, built and minified into /src/web/dist ---
FROM ${NODE_IMAGE} AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build && test -f dist/index.html

# --- build: the release binary, with the UI built in ---
# Built on Debian 12 (bookworm) to match the runtime's C library.
FROM ${RUST_IMAGE} AS build
ARG TARGETPLATFORM
# No symbol table in the binary: smaller image.
ENV CARGO_PROFILE_RELEASE_STRIP=symbols
WORKDIR /src/console
COPY console/ ./
COPY --from=web /src/web/dist /src/web/dist
# The crate registry and target folder are kept between builds (BuildKit cache mounts), so a
# source change rebuilds only this crate. It is always rebuilt here so the UI it embeds is the
# one just built. The binary is copied out because the target folder is not part of the image.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,id=pgrdf-console-target-${TARGETPLATFORM},target=/src/console/target,sharing=locked \
    cargo clean --release -p pgrdf-console \
 && cargo build --release --locked \
 && install -D -m 0755 target/release/pgrdf-console /out/pgrdf-console \
 && install -d -m 0700 /out/home/.cache

# --- runtime: the binary alone ---
FROM ${RUNTIME_IMAGE} AS runtime
ARG VERSION
ARG REVISION
LABEL org.opencontainers.image.title="pgrdf-console" \
      org.opencontainers.image.description="Web console and MCP endpoint for pgRDF, the PostgreSQL RDF extension: one binary serving the UI, /api and /mcp" \
      org.opencontainers.image.source="https://github.com/styk-tv/pgrdf-web-console" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
COPY --from=build /out/pgrdf-console /pgrdf-console
# The backup folder, owned by the runtime user so a volume mounted on it is writable.
COPY --from=build --chown=65532:65532 /out/home/ /home/nonroot/
ENV HOME=/home/nonroot \
    HOST=0.0.0.0 \
    PORT=3303
# The distroless nonroot user, by number so runAsNonRoot checks can see it.
USER 65532:65532
EXPOSE 3303
# The binary asks its own /api/health (no shell or curl in this image). This is liveness only:
# it says the server answers, not that the database does; /api/door reports the database.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/pgrdf-console", "--health"]
ENTRYPOINT ["/pgrdf-console"]
