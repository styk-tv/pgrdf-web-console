# Providing the pgRDF extension to the compose stack

The `compose/compose.yml` stack is local-dev: it starts stock
`postgres:17.4` with `shared_preload_libraries=pgrdf` and bind-mounts the
extension files from `compose/extensions/`. Those files are **not** vendored
in this repo — supply the **v0.6.14** artifacts before `npm run db:up`:

- `compose/extensions/lib/pgrdf.so`
- `compose/extensions/share/extension/pgrdf.control` (tracked, pinned to `0.6.14`)
- `compose/extensions/share/extension/pgrdf--0.6.14.sql`

Two ways to get them:

1. **Attested OCI bundle** — anonymous, zero credentials:

   ```sh
   oras pull ghcr.io/styk-tv/pgrdf-bundle:0.6.14
   # verify provenance
   gh attestation verify oci://ghcr.io/styk-tv/pgrdf-bundle:0.6.14 --repo styk-tv/pgRDF
   ```

   Then place the matching per-platform `.so` and `pgrdf--0.6.14.sql` into
   `compose/extensions/` (the `.control` is already in place).

2. **Sibling build** — from a checkout of `../pgRDF`, build the extension and
   copy its `*.so` / `pgrdf--0.6.14.sql` output into `compose/extensions/`.

The PostgreSQL major in the compose image (`17`) must match the major the
`.so` was built for.
