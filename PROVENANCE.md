# Provenance

How an image of the console is built and published, and how to check one before you use it.
These rules bind every release. The current release and its digests are in `LATEST.md`.

## What is published

One container image, for `linux/amd64` and `linux/arm64`:

```
ghcr.io/styk-tv/pgrdf-console:X.Y.Z          both architectures (an index)
ghcr.io/styk-tv/pgrdf-console:X.Y.Z-amd64
ghcr.io/styk-tv/pgrdf-console:X.Y.Z-arm64
```

It holds one binary, `/pgrdf-console`, with the web UI built in. That path is a contract:
other images copy the binary from it, so it does not move without a note in the release.

```dockerfile
COPY --from=ghcr.io/styk-tv/pgrdf-console@sha256:<index digest> /pgrdf-console /usr/local/bin/pgrdf-console
```

The binary needs only the C library (`libc`, `libm`, `libgcc_s`), no CA certificates for its
health probe, no writable filesystem in read-only posture, and no particular user id.

## The rules

1. **CI only.** Images are built and pushed by `.github/workflows/release.yml` on GitHub
   Actions, from a tag. Nobody pushes an image from a workstation.
2. **One number.** The tag `vX.Y.Z`, the version in `console/Cargo.toml`, the image label
   `org.opencontainers.image.version`, what `/pgrdf-console --version` prints and what the
   door reports are the same `X.Y.Z`. The release stops if they differ. Versions only go up
   and are never reused: if a release fails after its tag was pushed, the next one takes
   the next number.
3. **A boot gate before anything is pushed.** On each architecture, on its own runner, the
   image that is about to be published is started against a fresh PostgreSQL with pgRDF
   installed (`ci/boot-gate.sh`). It must report the version being released, answer from the
   database as the expected role, answer `/mcp` and refuse a write in read-only posture, and
   run with a read-only root filesystem, an arbitrary user id and no CA certificates. If
   either architecture fails, nothing is pushed and nothing is attested.
4. **Pinned inputs.** Every base image in the `Dockerfile` and the gate is pinned by the
   digest of its multi-arch index, and every GitHub Action by its commit. Both architectures
   build from the same pins. A pin moves in a commit, on purpose.
5. **Upstream is verified before it is used.** The gate installs the attested pgRDF
   extension bundle by digest, after `gh attestation verify` accepted it.
6. **Everything published is attested.** Each architecture's manifest and the index carry
   a SLSA Build Provenance v1 attestation, signed through Sigstore and stored beside the
   image.
7. **Both architectures are one release.** Before the index is attested, the two images must
   carry the same commit in `org.opencontainers.image.revision` (the full 40 hex of the
   tagged commit), the same version, the same glibc floor and the same libraries.
8. **`LATEST.md` moves last.** It is written by the workflow, only after
   `gh attestation verify` accepted the index and both architecture manifests and the image
   was pulled and run without credentials. It is never edited by hand.

## Check an image

```sh
gh attestation verify oci://ghcr.io/styk-tv/pgrdf-console@sha256:<digest> --repo styk-tv/pgrdf-web-console
docker run --rm ghcr.io/styk-tv/pgrdf-console@sha256:<digest> --version
```

Build on a digest, never on a tag.

## Cut a release

1. Set the version in `console/Cargo.toml` (and `console/Cargo.lock`), commit, push.
2. Optional: run the `release` workflow by hand from `main`. That is a dry run: it builds
   and gates both architectures and pushes nothing.
3. Tag the commit `vX.Y.Z` and push the tag.
4. The workflow publishes, attests, verifies and then advances `LATEST.md`.

## Disclosure

This repository is public. Commits, issues, pull requests and documents name only what is
public: the console's behaviour, versions and measured numbers. They do not name private
infrastructure, hosts, accounts or credentials. Test data uses neutral names.
