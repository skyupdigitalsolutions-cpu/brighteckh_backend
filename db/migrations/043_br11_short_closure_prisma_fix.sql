-- 043_br11_short_closure_prisma_fix.sql
--
-- Purely technical, additive fix for Prisma Client codegen (same pattern as 004 / 010 / 019).
-- br11_line_short_closures.sales_order_line_id is UNIQUE (039), so the composite FK
-- (company_id, sales_order_line_id) -> br11_sales_order_lines is already one-to-one; Prisma needs a unique index
-- matching the FK fields exactly. Implied by the existing UNIQUE; no new business rule.
ALTER TABLE br11_line_short_closures
  ADD CONSTRAINT br11_line_short_closures_company_line_uniq UNIQUE (company_id, sales_order_line_id);
