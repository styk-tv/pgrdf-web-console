-- Extra grants for a console in full posture (PGRDF_POSTURE=full), after role-read-only.sql:
--   psql -v role=pgrdf_mcp__my_bench -f role-full.sql
-- Never GRANT ALL or TRIGGER on pgRDF's tables (see pgRDF's install guide).
GRANT INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgrdf TO :"role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgrdf TO :"role";
-- The console keeps its lifecycle ledger here and creates the table itself.
CREATE SCHEMA IF NOT EXISTS pgrdf_mcp AUTHORIZATION :"role";
