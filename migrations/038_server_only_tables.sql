-- Only the server reads and writes the App's tables
-- The App and the Website both use the service key, which these rules do not limit
-- Any other key gets nothing, as inquiries and inquiry_items have been set up from the start
ALTER TABLE IF EXISTS public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.exhibitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.exhibition_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.benchmark_garments ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.benchmark_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.model_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.exh_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.exh_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.customer_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.product_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.website_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.product_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.curated_edits ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.curated_edit_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.product_slug_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.sale_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.sale_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.photoshoot_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
-- The same for tables made later
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
