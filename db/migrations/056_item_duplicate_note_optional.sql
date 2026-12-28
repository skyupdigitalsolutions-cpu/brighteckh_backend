-- 056 · Duplicate review note optional on new Item Master rows (product owner, 28 Dec 2026).
-- The manual "duplicate review note" (BR-01B IM-030) is replaced by the automatic same-name check (409 DUPLICATE_SUSPECTED,
-- confirm to save). Customers and suppliers already had a nullable column; only fdn_item_master enforced NOT NULL.
-- Relaxes that one constraint. Existing rows keep their notes; nothing is dropped or rewritten.
-- fdn_assembly_master (Assembly Master) and assemblies (equipment models) are unchanged: their note stays required.
ALTER TABLE fdn_item_master ALTER COLUMN duplicate_review_note DROP NOT NULL;
