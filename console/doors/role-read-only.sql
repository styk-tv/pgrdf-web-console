-- The database role for a console in read-only posture (PGRDF_POSTURE=read-only).
-- Run as a superuser in the database that holds pgRDF, after CREATE EXTENSION pgrdf:
--   psql -v role=pgrdf_mcp__my_bench -f role-read-only.sql
-- The role name is "pgrdf_mcp__" + PGRDF_INSTANCE with dashes turned to underscores; the
-- console refuses every call when it is connected as any other role.
-- Each statement is one line, so it can also be fed to `postgres --single`.
CREATE ROLE :"role" LOGIN;
-- Since pgRDF 0.6.42 a role is listed only the graphs it owns unless it is an admin.
-- pg_read_all_data makes it one for listing and adds no right to write.
GRANT pg_read_all_data TO :"role";
GRANT USAGE ON SCHEMA pgrdf TO :"role";
GRANT SELECT ON ALL TABLES IN SCHEMA pgrdf TO :"role";
-- Optional: server-wide counters in the status answer.
GRANT EXECUTE ON FUNCTION pgrdf.stats() TO :"role";
-- The disk guard: what one query may spill to temporary files. Pick your own size.
ALTER ROLE :"role" SET temp_file_limit = '4GB';
