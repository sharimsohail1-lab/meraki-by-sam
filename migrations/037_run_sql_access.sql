-- Only the server runs SQL through run_sql()
-- The grant comes first because the runner sends each statement through run_sql() itself
GRANT EXECUTE ON FUNCTION public.run_sql(text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.run_sql(text) FROM PUBLIC, anon, authenticated;
